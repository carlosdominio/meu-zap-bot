const qrcodeTerminal = require('qrcode-terminal');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');  
const QRCode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');

// ─── PostgreSQL para sessão do WhatsApp ───────────────────────────────────────
const { Pool } = require('pg');
const pgPool = process.env.DATABASE_URL ? new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
}) : null;

if (pgPool) {
    pgPool.on('error', (err) => {
        console.error('❌ [PostgreSQL Pool] Erro em conexão ociosa:', err.message);
    });
}

let baileysModulePromise = null;
let customBaileysLoader = null;
function getBaileysModule() {
    if (customBaileysLoader) {
        return Promise.resolve(customBaileysLoader());
    }
    if (!baileysModulePromise) {
        baileysModulePromise = import('@whiskeysockets/baileys');
    }
    return baileysModulePromise;
}

/** Runs lazy async task factories in bounded concurrent batches to avoid pool spikes. */
async function runInBatches(taskFactories, batchSize = 10) {
    for (let i = 0; i < taskFactories.length; i += batchSize) {
        await Promise.all(taskFactories.slice(i, i + batchSize).map(fn => fn()));
    }
}

let zapSessionSchemaReady = false;
let zapDbSchemaReady = false;
let pgAuthDisabledReason = null;

function getLocalAuthDir() {
    return process.env.LOCAL_AUTH_DIR || 'auth_info_baileys';
}

/** Identifies fatal PostgreSQL auth/config errors that cannot recover via retries. */
function isFatalPostgresConfigError(err) {
    if (!err) return false;
    const code = String(err.code || '').toUpperCase();
    const msg = String(err.message || '');
    if (['28P01', '28000', '3D000', '3F000', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
        return true;
    }
    return /password authentication failed|role .* does not exist|database .* does not exist|no pg_hba\.conf entry/i.test(msg);
}

/** Ensures the zap_session table exists once per process before querying auth keys. */
async function ensureZapSessionTable() {
    if (!pgPool || pgAuthDisabledReason || zapSessionSchemaReady) return;
    await pgPool.query(`
        CREATE TABLE IF NOT EXISTS zap_session (
            id TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TIMESTAMP DEFAULT NOW()
        )
    `);
    zapSessionSchemaReady = true;
}

/** Ensures the zap_db table exists once per process before reading/writing bot state. */
async function ensureZapDbTable() {
    if (!pgPool || pgAuthDisabledReason || zapDbSchemaReady) return;
    await pgPool.query(`
        CREATE TABLE IF NOT EXISTS zap_db (
            id TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TIMESTAMP DEFAULT NOW()
        )
    `);
    zapDbSchemaReady = true;
}

/** Loads Baileys auth state in PostgreSQL, falling back locally only on fatal Postgres config errors. */
async function usePostgresAuthState() {
    const baileys = await getBaileysModule();
    const { initAuthCreds, BufferJSON, proto, useMultiFileAuthState } = baileys;
    const localAuthDir = getLocalAuthDir();

    if (!pgPool || pgAuthDisabledReason) {
        console.log(pgAuthDisabledReason
            ? `⚠️ [Auth] PostgreSQL desabilitado (${pgAuthDisabledReason}). Usando ${localAuthDir} local.`
            : `⚠️ [Auth] DATABASE_URL não configurada. Usando ${localAuthDir} local.`
        );
        return useMultiFileAuthState(localAuthDir);
    }

    try {
        await ensureZapSessionTable();
    } catch (err) {
        if (isFatalPostgresConfigError(err)) {
            pgAuthDisabledReason = err.message;
            console.warn(`⚠️ [Auth] Falha fatal de configuração no PostgreSQL (${err.message}). Alternando para ${localAuthDir} local para liberar o QR Code.`);
            return useMultiFileAuthState(localAuthDir);
        }
        throw err;
    }

    const readData = async (id, throwOnDbError = false) => {
        let res;
        try {
            res = await Promise.race([
                pgPool.query('SELECT value FROM zap_session WHERE id = $1', [id]),
                new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout ao ler ${id} no PostgreSQL`)), 6000))
            ]);
        } catch (err) {
            if (throwOnDbError) throw err;
            console.error(`❌ [PostgreSQL] Erro ao consultar ${id}:`, err.message);
            return null;
        }
        if (!res.rows || res.rows.length === 0) return null;
        try {
            return JSON.parse(res.rows[0].value, BufferJSON.reviver);
        } catch (err) {
            console.error(`❌ [PostgreSQL] JSON corrompido ao ler ${id}:`, err.message);
            return null;
        }
    };

    const writeData = async (id, data) => {
        try {
            const value = JSON.stringify(data, BufferJSON.replacer);
            await pgPool.query(
                'INSERT INTO zap_session (id, value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (id) DO UPDATE SET value = $2, updated_at = NOW()',
                [id, value]
            );
        } catch (e) { console.error(`❌ [PostgreSQL] Erro ao salvar ${id}:`, e.message); }
    };

    let existingCreds;
    try {
        // Erros transitórios de banco propagam para retry; erros fatais de senha/host liberam fallback local
        existingCreds = await readData('creds', true);
    } catch (err) {
        if (isFatalPostgresConfigError(err)) {
            pgAuthDisabledReason = err.message;
            console.warn(`⚠️ [Auth] Falha fatal ao ler creds no PostgreSQL (${err.message}). Alternando para ${localAuthDir} local para liberar o QR Code.`);
            return useMultiFileAuthState(localAuthDir);
        }
        throw err;
    }
    const credsData = existingCreds || initAuthCreds();

    const state = {
        creds: credsData,
        keys: {
            get: async (type, ids) => {
                const data = {};
                if (!Array.isArray(ids) || ids.length === 0) return data;
                const dbKeys = ids.map((id) => `${type}-${id}`);
                try {
                    const res = await pgPool.query(
                        'SELECT id, value FROM zap_session WHERE id = ANY($1::text[])',
                        [dbKeys]
                    );
                    const byDbKey = new Map();
                    for (const row of (res.rows || [])) {
                        try {
                            let value = JSON.parse(row.value, BufferJSON.reviver);
                            if (type === 'app-state-sync-key' && value) {
                                value = proto.Message.AppStateSyncKeyData.fromObject(value);
                            }
                            byDbKey.set(row.id, value);
                        } catch (parseErr) {
                            console.error(`❌ [PostgreSQL] Erro ao decodificar chave ${row.id}:`, parseErr.message);
                        }
                    }
                    for (const id of ids) {
                        const fullKey = `${type}-${id}`;
                        data[id] = byDbKey.has(fullKey) ? byDbKey.get(fullKey) : null;
                    }
                } catch (err) {
                    console.error(`❌ [PostgreSQL] Erro ao buscar lote de chaves (${type}):`, err.message);
                    for (const id of ids) data[id] = null;
                }
                return data;
            },
            set: async (data) => {
                const upserts = [];
                const deletes = [];
                for (const category in data) {
                    for (const id in data[category]) {
                        const value = data[category][id];
                        const fullKey = `${category}-${id}`;
                        if (value) {
                            upserts.push({ id: fullKey, value: JSON.stringify(value, BufferJSON.replacer) });
                        } else {
                            deletes.push(fullKey);
                        }
                    }
                }
                for (let i = 0; i < upserts.length; i += 50) {
                    const chunk = upserts.slice(i, i + 50);
                    try {
                        await pgPool.query(
                            `INSERT INTO zap_session (id, value, updated_at)
                             SELECT k, v, NOW() FROM UNNEST($1::text[], $2::text[]) AS t(k, v)
                             ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
                            [chunk.map(c => c.id), chunk.map(c => c.value)]
                        );
                    } catch (err) {
                        console.error('❌ [PostgreSQL] Erro ao gravar lote de chaves:', err.message);
                    }
                }
                if (deletes.length > 0) {
                    try {
                        await pgPool.query('DELETE FROM zap_session WHERE id = ANY($1::text[])', [deletes]);
                    } catch (err) {
                        console.error('❌ [PostgreSQL] Erro ao remover lote de chaves:', err.message);
                    }
                }
            }
        }
    };

    // Serializa gravações de creds para evitar race conditions durante o pareamento
    let credsWriteQueue = Promise.resolve();
    const saveCreds = () => {
        credsWriteQueue = credsWriteQueue
            .catch(() => {})
            .then(() => writeData('creds', state.creds));
        return credsWriteQueue;
    };
    console.log(existingCreds?.me?.id
        ? `✅ [PostgreSQL] Sessão pareada carregada do banco (${existingCreds.me.id})!`
        : '✅ [PostgreSQL] Estado de sessão carregado do banco (aguardando pareamento QR).'
    );
    return { state, saveCreds };
}

async function clearPostgresSession() {
    if (!pgPool || pgAuthDisabledReason) return;
    try {
        await pgPool.query('DELETE FROM zap_session');
        console.log('🗑️ [PostgreSQL] Sessão apagada do banco.');
    } catch (e) { console.error('❌ Erro ao apagar sessão:', e.message); }
}

// Banco de dados local
const low = require('lowdb');

function readLocalDbJson() {
    try {
        if (fs.existsSync('db.json')) {
            return JSON.parse(fs.readFileSync('db.json', 'utf8'));
        }
    } catch (_) {}
    return {};
}

class PostgresAdapter {
    constructor(key) {
        this.key = key;
    }
    
    async read() {
        if (!pgPool || pgAuthDisabledReason) {
            return readLocalDbJson();
        }
        
        try {
            await ensureZapDbTable();
            const res = await pgPool.query('SELECT value FROM zap_db WHERE id = $1', [this.key]);
            if (res.rows.length > 0) {
                return JSON.parse(res.rows[0].value);
            }
        } catch (e) {
            console.error("❌ [PostgreSQL DB] Erro ao ler banco de dados:", e.message);
            if (isFatalPostgresConfigError(e)) {
                pgAuthDisabledReason = e.message;
                return readLocalDbJson();
            }
        }
        return {};
    }
    
    async write(data) {
        if (!pgPool || pgAuthDisabledReason) {
            fs.writeFileSync('db.json', JSON.stringify(data, null, 2), 'utf8');
            return;
        }
        
        try {
            const value = JSON.stringify(data);
            await pgPool.query(
                'INSERT INTO zap_db (id, value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (id) DO UPDATE SET value = $2, updated_at = NOW()',
                [this.key, value]
            );
        } catch (e) {
            console.error("❌ [PostgreSQL DB] Erro ao gravar banco de dados:", e.message);
            if (isFatalPostgresConfigError(e)) {
                pgAuthDisabledReason = e.message;
                try { fs.writeFileSync('db.json', JSON.stringify(data, null, 2), 'utf8'); } catch (_) {}
            }
        }
    }
}

const adapter = new PostgresAdapter('meu_zap_db');
let db;

async function initDB() {
    db = await low(adapter);
    await db.defaults({ chats: {}, pedidoIdToJid: {}, settings: { caixaFechado: 'aberto' }, lastNotifications: {}, surveysSent: {}, phoneToLid: {}, lidToPhone: {} }).write();
    await migrateInlineImagesToFiles();
    console.log(pgPool ? '✅ Banco de dados pronto (PostgreSQL)' : '⚠️ Banco de dados pronto (db.json local - DATABASE_URL não configurada)');
}

const app = express();
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET,PUT,POST,DELETE,OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, Content-Length, X-Requested-With');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
});
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" }, maxHttpBufferSize: 1e8 });

const port = process.env.PORT || 3002;
const getFormattedTime = (date = new Date()) => {
    return (date instanceof Date ? date : new Date(date)).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
};
const DELIVERY_API_URL = process.env.DELIVERY_API_URL || 'https://garconnexpress.vercel.app/api/pedidos';

app.get('/qr', (req, res) => {
    const forceNew = req.query.refresh === '1';
    if (statusConexao === 'CONECTADO') {
        return res.send('<html><body style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;background:#e5ddd5;"> <div style="background:white;padding:40px;border-radius:20px;box-shadow:0 4px 15px rgba(0,0,0,0.1);text-align:center;"> <h1 style="color:#075e54;">✅ Bot Conectado!</h1> <p style="color:#555;">O robô já está operando normalmente.</p> </div> </body></html>');
    }

    if (forceNew || (!lastQr && !isConnectingWhatsApp && !reconnectTimer)) {
        requestWhatsAppQrOrReconnect('http_qr', forceNew);
    }

    const tokenParam = req.query.token ? `token=${encodeURIComponent(req.query.token)}` : '';
    const refreshHref = `/qr?${tokenParam ? tokenParam + '&' : ''}refresh=1`;

    if (lastQr && statusConexao === 'AGUARDANDO QR') {
        res.send(`
            <html>
                <body style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;background:#e5ddd5;margin:0;">
                    <div style="background:white;padding:40px;border-radius:20px;box-shadow:0 4px 15px rgba(0,0,0,0.1);text-align:center;">
                        <h2 style="color:#075e54;margin-bottom:20px;">📸 Escaneie para Conectar</h2>
                        <div style="background:#eee;padding:20px;border-radius:10px;display:inline-block;">
                            <img src="${lastQr}" style="width:300px;height:300px;display:block;" />
                        </div>
                        <p style="margin-top:20px;color:#666;">Status: <strong style="color:#25d366;">${statusConexao}</strong></p>
                        <p style="font-size:12px;color:#999;">A página atualiza sozinha a cada 5 segundos.</p>
                        <a href="${refreshHref}" style="display:inline-block;margin-top:12px;padding:10px 18px;background:#00a884;color:white;text-decoration:none;border-radius:8px;font-weight:bold;">🔄 Gerar Novo QR Code</a>
                    </div>
                    <script>setTimeout(() => { location.href = '/qr?${tokenParam}'; }, 5000);</script>
                </body>
            </html>
        `);
    } else {
        const diagInfo = lastConnectError || (lastDisconnectCode ? `Código ${lastDisconnectCode}` : '');
        res.send(`<html><body style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;background:#e5ddd5;"> <div style="background:white;padding:40px;border-radius:20px;box-shadow:0 4px 15px rgba(0,0,0,0.1);text-align:center;"> <h2 style="color:#075e54;">⏳ Gerando QR Code automaticamente...</h2> <p style="color:#666;">Aguarde alguns segundos que o QR aparecerá nesta tela.</p> ${diagInfo ? `<p style="color:#b45309;font-size:12px;">Status interno: ${diagInfo}</p>` : ''} <a href="${refreshHref}" style="display:inline-block;margin-top:14px;padding:10px 18px;background:#00a884;color:white;text-decoration:none;border-radius:8px;font-weight:bold;">🔄 Forçar Novo QR</a> </div> <script>setTimeout(() => { location.href = '/qr?${tokenParam}'; }, 3000);</script> </body></html>`);
    }
});

// --- ENDPOINTS PARA O CHAT FLUTUANTE DO PAINEL ADMIN ---
app.get('/api/chats', (req, res) => {
    if (!db) return res.status(500).json({ error: 'DB não inicializado' });
    const chats = db.get('chats').value() || {};
    const includeHidden = req.query.include_hidden === 'true' || req.query.all === 'true';
    const list = Object.keys(chats)
        .filter(jid => includeHidden || !chats[jid].hidden)
        .map(jid => ({
            jid,
            name: chats[jid].name || jid.split('@')[0],
            atendimentoManual: !!chats[jid].atendimentoManual,
            unreadCount: chats[jid].unreadCount || 0,
            estado: chats[jid].estado || 'normal',
            lastUpdate: chats[jid].lastUpdate || 0,
            hidden: !!chats[jid].hidden,
            lastMessage: chats[jid].messages && chats[jid].messages.length > 0 
                ? chats[jid].messages[chats[jid].messages.length - 1].text 
                : ""
        }))
        .sort((a, b) => b.lastUpdate - a.lastUpdate);
    res.json(list);
});

app.get('/api/debug-db', (req, res) => {
    if (!db) return res.status(500).json({ error: 'DB não inicializado' });
    res.json(db.value());
});

app.post('/api/chats/:jid/hide', async (req, res) => {
    if (!db) return res.status(500).json({ error: 'DB não inicializado' });
    const rawJid = req.params.jid;
    const unhide = req.query.unhide === 'true';
    const hidden = unhide ? false : (req.body && typeof req.body.hidden !== 'undefined' ? req.body.hidden : true);

    const chats = db.get('chats').value() || {};
    const jid = findExistingChatJid(rawJid, chats);
    if (chats[jid]) {
        chats[jid].hidden = hidden;
        await db.set('chats', chats).write();
        if (hidden) {
            io.emit('chat_hidden', jid);
        } else {
            io.emit('chat_unhidden', jid);
        }
        res.json({ success: true });
    } else {
        res.status(404).json({ error: 'Chat não encontrado' });
    }
});

app.get('/api/chats/:jid/messages', async (req, res) => {
    if (!db) return res.status(500).json({ error: 'DB não inicializado' });
    const rawJid = req.params.jid;
    const chats = db.get('chats').value() || {};
    const jid = findExistingChatJid(rawJid, chats);
    const chat = chats[jid];
    if (!chat) return res.status(404).json({ error: 'Conversa não encontrada' });
    
    // Só grava no DB e emite se realmente havia mensagens não lidas (evita escrita redundante)
    if ((chat.unreadCount || 0) > 0) {
        chat.unreadCount = 0;
        await db.set('chats', chats).write();
        io.emit('status_atendimento', { jid, atendimentoManual: !!chat.atendimentoManual, unreadCount: 0 });
    }

    res.json(chat.messages || []);
});

app.get('/api/resolve-number/:number', async (req, res) => {
    let number = req.params.number.replace(/\D/g, '');
    if (!number) {
        return res.status(400).json({ error: 'Número inválido.' });
    }
    
    if (number.startsWith('0')) {
        number = number.substring(1);
    }
    
    if (number.length <= 11) {
        number = '55' + number;
    }
    
    if (!sock || statusConexao !== "CONECTADO") {
        return res.json({ jid: number + '@s.whatsapp.net', exists: true, estimated: true });
    }
    
    try {
        const result = await sock.onWhatsApp(number);
        if (result && result[0] && result[0].exists) {
            const resolvedJid = result[0].jid;
            const phoneJid = number + '@s.whatsapp.net';
            await saveJidMapping(phoneJid, resolvedJid);
            return res.json({ jid: resolvedJid, exists: true });
        } else {
            return res.json({ jid: number + '@s.whatsapp.net', exists: false, message: 'Número não registrado no WhatsApp.' });
        }
    } catch (e) {
        console.error(`❌ [Resolve Number] Erro ao validar ${number}:`, e.message);
        return res.json({ jid: number + '@s.whatsapp.net', exists: true, estimated: true });
    }
});

app.post('/api/send-message', async (req, res) => {
    const { jid: rawJid, text } = req.body;
    if (!rawJid || !text) return res.status(400).json({ error: 'JID e texto são obrigatórios' });
    if (!sock || statusConexao !== 'CONECTADO') return res.status(503).json({ error: 'WhatsApp desconectado' });

    try {
        let finalJid = rawJid;
        // Resolve dinamicamente o JID oficial via WhatsApp para capturar mapeamentos LID vs Telefone
        if (rawJid && !rawJid.includes('@g.us')) {
            try {
                const cleanNum = rawJid.split('@')[0];
                const result = await sock.onWhatsApp(cleanNum);
                if (result && result[0] && result[0].exists) {
                    await saveJidMapping(rawJid, result[0].jid);
                    finalJid = result[0].jid;
                }
            } catch (e) {
                console.error("Erro ao resolver JID no send-message:", e.message);
            }
        }

        const chats = db.get('chats').value() || {};
        const jid = findExistingChatJid(finalJid, chats);
        const sent = await sendHumanizedMessage(jid, { text });
        
        if (!chats[jid]) {
            chats[jid] = { name: jid.split('@')[0], messages: [], unreadCount: 0 };
        }

        const chat = chats[jid];
        chat.atendimentoManual = true; // Força Modo Humano ao responder manualmente
        chat.lastUpdate = Date.now();

        const msgObj = {
            id: sent?.key?.id || ('admin-' + Date.now()),
            jid,
            from: jid,
            text,
            fromMe: true,
            time: getFormattedTime(),
            sender: getBotSenderId(),
            pushName: 'Admin'
        };

        if (!chat.messages) chat.messages = [];
        chat.messages.push(msgObj);
        if (chat.messages.length > 100) chat.messages.shift();

        await db.set('chats', chats).write();

        io.emit('new_msg', { jid, ...msgObj });
        io.emit('status_atendimento', { jid, atendimentoManual: true });

        res.json({ success: true, message: msgObj });
    } catch (e) {
        console.error(`Erro ao enviar mensagem pelo admin para ${rawJid}:`, e.message);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/chats/:jid/toggle-human', async (req, res) => {
    const rawJid = req.params.jid;
    const { atendimentoManual } = req.body;
    if (!db) return res.status(500).json({ error: 'DB não inicializado' });
    
    const chats = db.get('chats').value() || {};
    const jid = findExistingChatJid(rawJid, chats);
    if (!chats[jid]) return res.status(404).json({ error: 'Conversa não encontrada' });

    chats[jid].atendimentoManual = !!atendimentoManual;
    chats[jid].lastUpdate = Date.now();
    await db.set('chats', chats).write();

    io.emit('status_atendimento', { jid, atendimentoManual: !!atendimentoManual });
    res.json({ success: true, atendimentoManual: !!atendimentoManual });
});


const INACTIVITY_THRESHOLD = 15 * 60 * 1000; // 15 minutos
const CHAT_EXPIRY_THRESHOLD = 24 * 60 * 60 * 1000; // 24 horas
const MEDIA_DIR = path.join(__dirname, 'public', 'media');
const MAX_AUX_MAP_ENTRIES = 1000;
const MAX_LID_MAP_ENTRIES = 2000;

function getBotSenderId() {
    return sock?.user?.id || '';
}

function sanitizeFileId(rawId) {
    return String(rawId || Date.now()).replace(/[^a-zA-Z0-9._-]/g, '');
}

/** Writes a binary media buffer under public/media and returns its HTTP path. */
function persistMediaBuffer(buffer, fileName) {
    if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
    fs.writeFileSync(path.join(MEDIA_DIR, fileName), buffer);
    return `/media/${fileName}`;
}

/** Extracts the image buffer and normalized extension from a data:image base64 URL. */
function parseBase64Image(dataUrl) {
    const match = String(dataUrl || '').match(/^data:image\/([a-zA-Z0-9+.-]+);base64,/);
    let ext = match ? match[1].toLowerCase() : 'jpg';
    if (ext === 'jpeg') ext = 'jpg';
    if (!['jpg', 'png', 'webp', 'gif'].includes(ext)) ext = 'jpg';
    const base64Data = String(dataUrl || '').split(';base64,').pop();
    const buffer = Buffer.from(base64Data, 'base64');
    return { buffer, ext };
}

/** Decodes a data:image/... base64 URL to a file in public/media to keep DB memory small. */
function persistBase64Image(dataUrl, rawId) {
    const { buffer, ext } = parseBase64Image(dataUrl);
    const imageUrl = persistMediaBuffer(buffer, `img-${sanitizeFileId(rawId)}.${ext}`);
    return { buffer, imageUrl };
}

/** Moves any legacy inline data:image/... strings stored inside chats out to public/media files. */
async function migrateInlineImagesToFiles() {
    if (!db) return 0;
    const chats = db.get('chats').value() || {};
    let migrated = 0;
    for (const jid in chats) {
        const msgs = chats[jid]?.messages;
        if (!Array.isArray(msgs)) continue;
        for (const msg of msgs) {
            if (msg && typeof msg.imageUrl === 'string' && msg.imageUrl.startsWith('data:image/')) {
                try {
                    const { imageUrl } = persistBase64Image(msg.imageUrl, msg.id || `${Date.now()}-${migrated}`);
                    msg.imageUrl = imageUrl;
                    migrated += 1;
                } catch (_) {}
            }
        }
    }
    if (migrated > 0) {
        await db.set('chats', chats).write();
        console.log(`🖼️ [Cleanup] ${migrated} imagem(ns) inline migrada(s) para arquivos em disco.`);
    }
    return migrated;
}

/** Caps map object size by trimming the earliest keys when it exceeds maxKeys. */
function pruneMapEntries(mapObj, maxKeys) {
    if (!mapObj || typeof mapObj !== 'object') return false;
    const keys = Object.keys(mapObj);
    if (keys.length <= maxKeys) return false;
    for (const key of keys.slice(0, keys.length - maxKeys)) {
        delete mapObj[key];
    }
    return true;
}

/** Removes media files older than 24h that are no longer referenced by remaining chats. */
function cleanupOldMediaFiles(chats) {
    if (!fs.existsSync(MEDIA_DIR)) return 0;
    const activeMedia = new Set();
    for (const jid in chats) {
        const msgs = chats[jid]?.messages;
        if (!Array.isArray(msgs)) continue;
        for (const msg of msgs) {
            if (typeof msg?.imageUrl === 'string' && msg.imageUrl.startsWith('/media/')) activeMedia.add(msg.imageUrl);
            if (typeof msg?.audioUrl === 'string' && msg.audioUrl.startsWith('/media/')) activeMedia.add(msg.audioUrl);
        }
    }

    const now = Date.now();
    let removed = 0;
    for (const fileName of fs.readdirSync(MEDIA_DIR)) {
        const mediaPath = `/media/${fileName}`;
        if (activeMedia.has(mediaPath)) continue;
        try {
            const fullPath = path.join(MEDIA_DIR, fileName);
            const stat = fs.statSync(fullPath);
            if (stat.isFile() && (now - stat.mtimeMs) >= CHAT_EXPIRY_THRESHOLD) {
                fs.unlinkSync(fullPath);
                removed += 1;
            }
        } catch (_) {}
    }
    return removed;
}

async function cleanupOldChats() {
    if (!db) return;
    const chats = db.get('chats').value() || {};
    const now = Date.now();
    let changed = false;

    for (const jid in chats) {
        // Exceção: Não apaga notificações de sistema ou chats fixados
        if (chats[jid].isSystemNotification || chats[jid].isPinned) {
            continue;
        }

        if (chats[jid].lastUpdate && (now - chats[jid].lastUpdate) >= CHAT_EXPIRY_THRESHOLD) {
            console.log(`🧹 [Cleanup] Removendo chat inativo há mais de 24h: ${jid}`);
            delete chats[jid];
            changed = true;
            io.emit('chat_deleted', jid);
        }
    }

    if (changed) {
        await db.set('chats', { ...chats }).write();
    }

    const boundedMaps = [
        ['pedidoIdToJid', MAX_AUX_MAP_ENTRIES],
        ['lastNotifications', MAX_AUX_MAP_ENTRIES],
        ['surveysSent', MAX_AUX_MAP_ENTRIES],
        ['phoneToLid', MAX_LID_MAP_ENTRIES],
        ['lidToPhone', MAX_LID_MAP_ENTRIES]
    ];
    for (const [key, maxEntries] of boundedMaps) {
        const mapVal = db.get(key).value();
        if (mapVal && pruneMapEntries(mapVal, maxEntries)) {
            await db.set(key, mapVal).write();
        }
    }

    const removedMedia = cleanupOldMediaFiles(chats);
    if (removedMedia > 0) {
        console.log(`🧹 [Cleanup] ${removedMedia} arquivo(s) de mídia expirado(s) removido(s).`);
    }
}

async function checkInactivity() {
    if (!db || !sock || statusConexao !== 'CONECTADO') return;

    const chats = db.get('chats').value() || {};
    const now = Date.now();
    let changed = false;

    for (const jid in chats) {
        const chat = chats[jid];
        if (chat.atendimentoManual && (now - chat.lastUpdate) >= INACTIVITY_THRESHOLD) {
            console.log(`⏰ [Timeout] Encerrando atendimento manual para ${jid} por inatividade.`);
            chat.atendimentoManual = false;
            changed = true;

            // Notifica o painel
            io.emit('status_atendimento', { jid, atendimentoManual: false });

            // Envia mensagem ao cliente
            const timeoutMsg = "Seu atendimento foi encerrado devido à inatividade. O assistente virtual voltou a operar. Se precisar de algo, é só mandar mensagem novamente! 🤖";
            try {
                const s = await sendHumanizedMessage(jid, { text: timeoutMsg });
                const rObj = { 
                    id: s?.key?.id || ('timeout-' + Date.now()), 
                    text: timeoutMsg, 
                    fromMe: true, 
                    time: getFormattedTime(), 
                    sender: getBotSenderId(), 
                    pushName: 'Robô 🤖' 
                };
                // Atualiza o histórico local
                if (!chat.messages) chat.messages = [];
                chat.messages.push(rObj);
                if (chat.messages.length > 100) chat.messages.shift();
                io.emit('new_msg', { jid, ...rObj });
            } catch (e) {
                console.error(`❌ Erro ao enviar mensagem de timeout para ${jid}:`, e);
            }
        }

        // --- CHECAGEM DE INATIVIDADE DO MENU (5 MINUTOS) ---
        const MENU_INACTIVITY_THRESHOLD = 5 * 60 * 1000; // 5 minutos
        if (!chat.atendimentoManual && chat.estado && chat.estado !== 'normal' && (now - chat.lastUpdate) >= MENU_INACTIVITY_THRESHOLD) {
            console.log(`⏰ [Timeout Menu] Resetando estado de menu para ${jid} por inatividade.`);
            chat.estado = 'normal';
            chat.activePedidoId = null;
            changed = true;

            const menuTimeoutMsg = "Olá! Como você ficou sem interagir por alguns minutos, reiniciamos nossa conversa de volta ao menu inicial. Se precisar de algo, basta mandar uma nova mensagem! 🤖";
            try {
                const s = await sendHumanizedMessage(jid, { text: menuTimeoutMsg });
                const rObj = { 
                    id: s?.key?.id || ('menu-timeout-' + Date.now()), 
                    text: menuTimeoutMsg, 
                    fromMe: true, 
                    time: getFormattedTime(), 
                    sender: getBotSenderId(), 
                    pushName: 'Robô 🤖' 
                };
                if (!chat.messages) chat.messages = [];
                chat.messages.push(rObj);
                if (chat.messages.length > 100) chat.messages.shift();
                io.emit('new_msg', { jid, ...rObj });
            } catch (e) {
                console.error(`❌ Erro ao enviar mensagem de timeout de menu para ${jid}:`, e.message);
            }
        }
    }

    if (changed) {
        await db.set('chats', chats).write();
    }
}

const BOT_SECRET = process.env.BOT_SECRET || process.env.JWT_SECRET || 'seusegredomuitolouco123';

// Middleware de autenticação para servir o painel estático
app.use((req, res, next) => {
    if (req.path === '/' || req.path === '/index.html' || req.path === '/qr') {
        const token = req.query.token || req.headers['x-bot-token'];
        if (token !== BOT_SECRET) {
            return res.status(401).send('<h1>Acesso Não Autorizado</h1><p>Token de acesso inválido ou ausente.</p>');
        }
    }
    next();
});

// Middleware de segurança para as rotas de API do bot (/api/)
app.use('/api/', (req, res, next) => {
    const token = req.headers['authorization']?.split(' ')[1] || req.query.token || req.body.token;
    if (token !== BOT_SECRET) {
        return res.status(401).json({ error: 'Acesso não autorizado. Token inválido.' });
    }
    next();
});

app.use(express.static('public'));
app.get('/health', (req, res) => res.send('OK'));
function buildStatusPayload() {
    return {
        status: statusConexao,
        isConnecting: isConnectingWhatsApp,
        connectStep,
        hasPairedCreds: activePairHasCreds,
        authMode: (pgPool && !pgAuthDisabledReason) ? 'postgres' : 'local_fallback',
        postgresWarning: pgAuthDisabledReason,
        lastDisconnectCode,
        lastConnectError,
        reconnectAttempt
    };
}

app.get('/status', (req, res) => res.json(buildStatusPayload()));

// ROTA PARA NOTIFICAÇÕES DE STATUS DE DELIVERY
app.post('/api/notify-delivery', async (req, res) => {
    let { number, status, pedidoId } = req.body;
    
    // 1. Normalização de dados
    status = String(status || '').toLowerCase().trim();
    pedidoId = String(pedidoId || '').trim();
    
    console.log(`📦 [Delivery] Nova notificação: Pedido=#${pedidoId}, Status=${status}`);

    if (!pedidoId) return res.status(400).json({ error: 'pedidoId é obrigatório' });

    const chats = db ? db.get('chats').value() || {} : {};
    let jid = number;
    if (jid && !jid.includes('@')) {
        jid = jid.replace(/\D/g, '') + '@s.whatsapp.net';
    }
    
    // Resolve dinamicamente o JID oficial via WhatsApp para capturar mapeamentos LID vs Telefone
    if (jid && sock && statusConexao === 'CONECTADO') {
        try {
            const cleanNum = jid.split('@')[0];
            const result = await sock.onWhatsApp(cleanNum);
            if (result && result[0] && result[0].exists) {
                await saveJidMapping(jid, result[0].jid);
                jid = result[0].jid; // Usa o JID oficial (LID ou Telefone retornado)
            }
        } catch (e) {
            console.error("Erro ao resolver JID no webhook:", e.message);
        }
    }
    
    // Converte o JID recebido para o JID consolidado no banco (resolvendo 55 e contrapartes)
    let targetJid = jid ? findExistingChatJid(jid, chats) : null;

    // 2. Busca robusta pelo JID
    if (db) {
        const mapping = db.get('pedidoIdToJid').value() || {};
        if (mapping[pedidoId] && mapping[pedidoId] !== 'undefined') {
            targetJid = findExistingChatJid(mapping[pedidoId], chats);
        } else {
            const foundJid = Object.keys(chats).find(k => 
                String(chats[k].activePedidoId) === pedidoId || 
                String(chats[k].ultimoPedidoId) === pedidoId
            );
            if (foundJid) targetJid = findExistingChatJid(foundJid, chats);
        }
        
        if (targetJid && targetJid !== 'undefined') {
            targetJid = findExistingChatJid(targetJid, chats);
            mapping[pedidoId] = targetJid;
            await db.set('pedidoIdToJid', mapping).write();
        }
    }

    if (!targetJid || targetJid === 'undefined') return res.status(404).json({ error: 'JID não encontrado' });

    // Captura o nome cadastrado no formulário (no corpo da requisição ou consultando a API do pedido)
    let capturedName = req.body.nome || req.body.name || req.body.cliente || req.body.clienteNome;
    
    if (capturedName && typeof capturedName === 'object') {
        capturedName = capturedName.nome || capturedName.name || capturedName.cliente || null;
    }
    
    if (capturedName && typeof capturedName === 'string') {
        capturedName = capturedName.trim();
        const cleanName = capturedName.replace(/\D/g, '');
        if (cleanName && cleanName.length >= 8 && (targetJid.includes(cleanName) || cleanName.includes(targetJid.split('@')[0]))) {
            capturedName = null;
        }
    } else {
        capturedName = null;
    }

    if (!capturedName && pedidoId) {
        try {
            const resp = await fetch(`${DELIVERY_API_URL}/${pedidoId}`);
            if (resp.ok) {
                const ped = await resp.json();
                let possibleName = ped.cliente || ped.nome || ped.clienteNome || ped.cliente_nome || ped.name;
                if (!possibleName && ped.observacao) {
                    const obsMatch = ped.observacao.match(/(?:👤\s*Cliente|Cliente):\s*([^\n\r]+)/i);
                    if (obsMatch && obsMatch[1]) {
                        possibleName = obsMatch[1].trim();
                    }
                }
                if (possibleName && typeof possibleName === 'object') {
                    possibleName = possibleName.nome || possibleName.name || '';
                }
                if (possibleName && typeof possibleName === 'string' && possibleName.trim()) {
                    possibleName = possibleName.trim();
                    const cleanName = possibleName.replace(/\D/g, '');
                    if (!(cleanName && cleanName.length >= 8 && (targetJid.includes(cleanName) || cleanName.includes(targetJid.split('@')[0])))) {
                        capturedName = possibleName;
                    }
                }
            }
        } catch (e) {
            console.error(`⚠️ [Delivery] Erro ao buscar nome do cliente para Pedido #${pedidoId}:`, e.message);
        }
    }

    if (capturedName && typeof capturedName === 'string') {
        const lowerName = capturedName.toLowerCase();
        if (lowerName === 'cliente' || lowerName === 'visitante' || lowerName === 'usuario') {
            capturedName = null;
        }
    }

    if (db && capturedName) {
        if (!chats[targetJid]) {
            chats[targetJid] = { name: capturedName, messages: [], unreadCount: 0, lastUpdate: Date.now(), estado: 'delivery', activePedidoId: pedidoId };
        } else if (!chats[targetJid].isOfficialName) {
            chats[targetJid].name = capturedName;
        }
        await db.set('chats', chats).write();
        console.log(`👤 [Delivery] Nome do cliente atualizado para: "${chats[targetJid].name}" (Pedido #${pedidoId})`);
    }

    // 3. Categorias e Deduplicação (Apenas Verificação Inicial)
    let currentCat = null;
    if (db) {
        const lastNotifCategory = db.get('lastNotifications').value() || {};
        const categories = {
            'recebido': 'RECEBIDO', 'preparando': 'PREPARANDO', 'pronto': 'PRONTO', 
            'saiu_entrega': 'SAIU_ENTREGA', 'entregue': 'ENTREGUE', 'servido': 'ENTREGUE',
            'concluido': 'FINALIZADO', 'finalizado': 'FINALIZADO', 'concluído': 'FINALIZADO', 'concluida': 'FINALIZADO', 'concluída': 'FINALIZADO', 'finalizada': 'FINALIZADO', 'pago': 'FINALIZADO', 'encerrado': 'FINALIZADO', 'fechado': 'FINALIZADO', 'aguardando_fechamento': 'FINALIZADO', 'cancelado': 'CANCELADO'
        };
        currentCat = categories[status];
        
        const sentCat = lastNotifCategory[pedidoId];

        // 1. Se já enviamos ESTA mesma categoria, ignoramos duplicata
        if (currentCat && sentCat === currentCat) {
            console.log(`⚠️ [Delivery] Categoria ${currentCat} já enviada para Pedido #${pedidoId}. Ignorando duplicata.`);
            return res.json({ success: true, info: 'Categoria já enviada' });
        }

        // 2. Se já finalizamos o pedido, ignoramos qualquer notificação de entrega que chegar depois
        if (currentCat === 'ENTREGUE' && sentCat === 'FINALIZADO') {
            console.log(`⚠️ [Delivery] Pedido #${pedidoId} já está FINALIZADO. Ignorando notificação de ENTREGA tardia.`);
            return res.json({ success: true, info: 'Pedido já finalizado' });
        }
    }

    const statusMessages = {
        'recebido': 'foi recebido com sucesso! 📝',
        'preparando': 'está sendo preparado! 👨‍🍳🔥',
        'pronto': 'já está PRONTO! 🥡✨',
        'saiu_entrega': 'acaba de SAIR PARA ENTREGA! 🛵💨',
        'entregue': 'foi ENTREGUE! 😋🥤',
        'servido': 'foi ENTREGUE! 😋🥤',
        'concluido': 'foi FINALIZADO com sucesso! 🌟',
        'concluído': 'foi FINALIZADO com sucesso! 🌟',
        'finalizado': 'foi FINALIZADO com sucesso! 🌟',
        'finalizada': 'foi FINALIZADO com sucesso! 🌟',
        'concluida': 'foi FINALIZADO com sucesso! 🌟',
        'concluída': 'foi FINALIZADO com sucesso! 🌟',
        'pago': 'foi FINALIZADO com sucesso! 🌟',
        'encerrado': 'foi FINALIZADO com sucesso! 🌟',
        'fechado': 'foi FINALIZADO com sucesso! 🌟',
        'aguardando_fechamento': 'foi FINALIZADO com sucesso! 🌟',
        'cancelado': 'foi CANCELADO. ❌'
    };

    const chatData = chats[targetJid] || {};
    const clientName = (chatData.name && chatData.name !== targetJid.split('@')[0]) ? chatData.name : 'cliente';
    
    // Lista de status que disparam o template de ENTREGA
    const isEntregueStatus = ['entregue', 'servido'].includes(status);
    
    // Lista de status que disparam o template de FINALIZAÇÃO
    const isFinalizedStatus = ['entregue', 'servido', 'concluido', 'finalizado', 'concluído', 'concluida', 'concluída', 'finalizada', 'pago', 'encerrado', 'fechado', 'aguardando_fechamento'].includes(status);

    if (status === 'recebido') return res.json({ success: true, info: 'Recebimento silenciado' });

    if (!sock || statusConexao !== 'CONECTADO') {
        console.error(`❌ [Delivery] Erro: Bot está ${statusConexao}. Não foi possível enviar para o Pedido #${pedidoId}`);
        return res.status(503).json({ error: 'Bot offline' });
    }

    try {
        // --- SEQUENCE PROTECTOR: Se for FINALIZAR mas não enviamos o ENTREGUE, envia agora primeiro ---
        if (db && isFinalizedStatus && !isEntregueStatus) {
            const lastNotifCategory = db.get('lastNotifications').value() || {};
            if (lastNotifCategory[pedidoId] !== 'ENTREGUE' && lastNotifCategory[pedidoId] !== 'FINALIZADO') {
                console.log(`⚡ [Sequence] Forçando mensagem de ENTREGA antes da FINALIZAÇÃO para Pedido #${pedidoId}`);
                const forceDeliveryMsg = `Olá, ${clientName}! 👋\n\n🔔 ATUALIZAÇÃO DO PEDIDO #${pedidoId}\n\nInformamos que seu pedido foi ENTREGUE! 🎉\nEsperamos que aproveite muito. Bom apetite! 😋🥤\n\nAtenciosamente,\nEquipe GuGA Bebidas 🍻`;
                await sendHumanizedMessage(targetJid, { text: forceDeliveryMsg });

                const dObj = { id: 'f-' + Date.now(), text: forceDeliveryMsg, fromMe: true, time: getFormattedTime(), sender: getBotSenderId(), pushName: 'Robô 🤖' };
                await saveMessage(targetJid, dObj, 'Robo');
                io.emit('new_msg', { jid: targetJid, ...dObj });

                lastNotifCategory[pedidoId] = 'ENTREGUE';
                await db.set('lastNotifications', lastNotifCategory).write();
                await new Promise(r => setTimeout(r, 2500)); // Pausa para garantir ordem no Zap
            }
        }

        let message = "";
        if (isEntregueStatus) {
            message = `Olá, ${clientName}! 👋\n\n🔔 ATUALIZAÇÃO DO PEDIDO #${pedidoId}\n\nInformamos que seu pedido foi ENTREGUE! 🎉\nEsperamos que aproveite muito. Bom apetite! 😋🥤\n\nAtenciosamente,\nEquipe GuGA Bebidas 🍻`;
        } else if (isFinalizedStatus) {
            message = `Olá, ${clientName}! 👋\n\n🔔 ATUALIZAÇÃO DO PEDIDO #${pedidoId}\n\n✅ PEDIDO FINALIZADO COM SUCESSO!\n\nAgradecemos imensamente pela sua preferência. Esperamos que sua experiência tenha sido excelente e que você aproveite cada detalhe! 😋🥤\n\nAtenciosamente,\nEquipe GuGA Bebidas 🍻`;
        } else {
            const statusText = statusMessages[status] || `está com o status: ${status}`;
            message = `Olá ${clientName}! 👋\n\n🔔 *ATUALIZAÇÃO DO PEDIDO #${pedidoId}*\n\nInformamos que seu pedido ${statusText}\n\nAtenciosamente,\n*Equipe GuGA Bebidas* 🍻`;
        }

        console.log(`🚀 [Delivery] Enviando mensagem de "${status}" para ${targetJid} (Pedido #${pedidoId})...`);
        const s = await sendHumanizedMessage(targetJid, { text: message });

        // --- SÓ SALVA A CATEGORIA NO BANCO SE O ENVIO FUNCIONOU ---
        if (db && currentCat) {
            const lastNotifCategory = db.get('lastNotifications').value() || {};
            lastNotifCategory[pedidoId] = currentCat;
            await db.set('lastNotifications', lastNotifCategory).write();
        }

        const rObj = { id: s?.key?.id || ('deliv-' + Date.now()), text: message, fromMe: true, time: getFormattedTime(), sender: getBotSenderId(), pushName: 'Robô 🤖' };
        await saveMessage(targetJid, rObj, 'Robo');
        io.emit('new_msg', { jid: targetJid, ...rObj });
        console.log(`✅ [Delivery] Mensagem enviada com sucesso para Pedido #${pedidoId}`);

        if (db) {
            if (!chats[targetJid]) chats[targetJid] = { name: targetJid.split('@')[0], messages: [], unreadCount: 0, lastUpdate: Date.now(), estado: 'delivery', activePedidoId: pedidoId };
            chats[targetJid].ultimoPedidoId = pedidoId;

            // Um pedido só é considerado TERMINAL quando é FINALIZADO ou CANCELADO
            const isTerminalStatus = isFinalizedStatus || status === 'cancelado';

            if (isTerminalStatus) {
                console.log(`✅ [Bot] Pedido #${pedidoId} atingiu status terminal (${status}).`);
                chats[targetJid].estado = 'normal';
                chats[targetJid].activePedidoId = null;
            } else {
                // Status intermediários (Recebido, Preparando, Pronto, A caminho, Entregue) mantêm o modo delivery
                chats[targetJid].estado = 'delivery';
                chats[targetJid].activePedidoId = pedidoId;
            }
            await db.set('chats', chats).write();

            const mapping = db.get('pedidoIdToJid').value() || {};
            mapping[String(pedidoId)] = targetJid;
            await db.set('pedidoIdToJid', mapping).write();
        }
        if (isFinalizedStatus) {
            const surveysSent = db.get('surveysSent').value() || {};
            if (surveysSent[pedidoId]) {
                console.log(`⚠️ [Survey] Pesquisa já enviada anteriormente para Pedido #${pedidoId}.`);
                return res.json({ success: true, info: 'Pesquisa já enviada' });
            }
            surveysSent[pedidoId] = true;
            await db.set('surveysSent', surveysSent).write();

            console.log(`⏳ [Survey] Agendando pesquisa para Pedido #${pedidoId} em 8 segundos...`);
            setTimeout(async () => {
                if (!sock || statusConexao !== 'CONECTADO') return;
                const surveyMessage = `Sua opinião é muito importante para nós! ⭐\n\nComo foi sua experiência com nosso atendimento e entrega?\n\nResponda com uma nota de *1 a 5*:\n\n1️⃣ - Muito Insatisfeito\n2️⃣ - Insatisfeito\n3️⃣ - Regular\n4️⃣ - Satisfeito\n5️⃣ - Muito Satisfeito\n\nAtenciosamente,\nEquipe GuGA Bebidas 🍻`;
                try {
                    const s2 = await sendHumanizedMessage(targetJid, { text: surveyMessage });
                    if (s2) {
                        // Ativa a flag de que há uma pesquisa aguardando resposta
                        if (db) {
                            const chatsDB = db.get('chats').value() || {};
                            if (chatsDB[targetJid]) {
                                chatsDB[targetJid].surveyPending = true;
                                await db.set('chats', chatsDB).write();
                            }
                        }
                        const rObj2 = { id: s2?.key?.id || ('surv-' + Date.now()), text: surveyMessage, fromMe: true, time: getFormattedTime(), sender: getBotSenderId(), pushName: 'Robô 🤖' };
                        await saveMessage(targetJid, rObj2, 'Robo');
                        io.emit('new_msg', { jid: targetJid, ...rObj2 });
                        console.log(`✅ [Survey] Pesquisa enviada para Pedido #${pedidoId}`);
                    }
                } catch (e) { console.error('❌ [Survey] Erro:', e.message); }
            }, 8000);
        }
        res.json({ success: true });
    } catch (e) { 
        console.error(`❌ [Delivery] Erro ao enviar mensagem para Pedido #${pedidoId}:`, e.message);
        res.status(500).json({ error: e.message }); 
    }
});

// ROTA PARA SINCRONIZAR STATUS DO CAIXA COM O PAINEL ADM
app.post('/api/sync-caixa', async (req, res) => {
    console.log('📩 [API] Requisicao em /api/sync-caixa:', req.body);
    let input = req.body.status !== undefined ? req.body.status : req.body.caixaFechado;
    if (input === undefined) return res.status(400).json({ error: 'Status ou caixaFechado é obrigatório' });
    
    let normalized = "aberto";
    const val = String(input).toLowerCase().trim();

    if (val === 'fechado' || val === 'true' || val === '1') {
        normalized = 'fechado';
    }
    
    if (db) {
        await db.get('settings').set('caixaFechado', normalized).write();
        io.emit('status_caixa', normalized);
        console.log(`🏪 [Sincronização] Status do Caixa atualizado via API para: ${normalized.toUpperCase()}`);
        return res.json({ success: true, status: normalized });
    }
    res.status(500).json({ error: 'DB não pronto' });
});

// ─── ROTA: Notificações do Painel ADM → WhatsApp do Admin ────────────────────
app.post('/api/notify-admin', async (req, res) => {
    const { titulo, descricao, numero } = req.body;

    if (!numero) return res.status(400).json({ error: 'numero é obrigatório' });
    if (!titulo)  return res.status(400).json({ error: 'titulo é obrigatório' });

    const cleanNumber = String(numero).replace(/\D/g, '');
    const jid = cleanNumber + '@s.whatsapp.net';

    if (!sock || statusConexao !== 'CONECTADO') {
        console.warn('⚠️ [Notif-Admin] Bot offline. Notificação ignorada:', titulo);
        return res.status(503).json({ error: 'Bot offline' });
    }

    const hora = getFormattedTime();
    const mensagem = `🔔 *PAINEL ADM — ${titulo}*\n\n${descricao || ''}\n\n🕒 _${hora}_`;

    try {
        // Envia SEM delay humanizado (notificação de sistema deve ser imediata)
        const sendingJid = getSendingJid(jid);
        const s = await sock.sendMessage(sendingJid, { text: mensagem });

        const msgObj = {
            id: s?.key?.id || ('adm-' + Date.now()),
            text: mensagem,
            fromMe: true,
            time: hora,
            sender: sock.user?.id,
            pushName: 'Notificações Meu zap 🔔 🤖'
        };

        if (db) {
            const chats = db.get('chats').value() || {};
            if (!chats[jid]) {
                chats[jid] = {
                    name: 'Notificações Meu zap 🔔 🤖',
                    messages: [],
                    unreadCount: 0,
                    lastUpdate: Date.now(),
                    estado: 'normal',
                    isSystemNotification: true
                };
            }
            // Garante nome e flag de sistema sempre
            chats[jid].name = 'Notificações Meu zap 🔔 🤖';
            chats[jid].isSystemNotification = true;
            chats[jid].lastUpdate = Date.now();
            chats[jid].unreadCount = (chats[jid].unreadCount || 0) + 1;
            if (!chats[jid].messages) chats[jid].messages = [];
            chats[jid].messages.push(msgObj);
            if (chats[jid].messages.length > 100) chats[jid].messages.shift();
            await db.set('chats', chats).write();
        }

        io.emit('new_msg', { jid, ...msgObj });
        console.log(`✅ [Notif-Admin] Enviado para ${jid}: ${titulo}`);
        res.json({ success: true });
    } catch (e) {
        console.error('❌ [Notif-Admin] Erro ao enviar:', e.message);
        res.status(500).json({ error: e.message });
    }
});

let statusConexao = "DESCONECTADO";
let sock = null;
let lastQr = null;

async function sendHumanizedMessage(jid, content, options = {}) {
    if (!sock || statusConexao !== "CONECTADO") return;
    try {
        const sendingJid = getSendingJid(jid);
        await sock.sendPresenceUpdate('composing', sendingJid);
        let delay = 1500 + (Math.random() * 2000);
        if (content.text) delay += Math.min(content.text.length * 30, 5000);
        await new Promise(resolve => setTimeout(resolve, delay));
        const result = await sock.sendMessage(sendingJid, content, options);
        await sock.sendPresenceUpdate('paused', sendingJid);
        return result;
    } catch (e) { throw e; }
}

async function getPedidoResumo(pedidoId, statusText, pushName) {
    try {
        const resp = await fetch(`${DELIVERY_API_URL}/${pedidoId}`);
        if (!resp.ok) return null;
        const ped = await resp.json();
        
        let itemsText = "";
        try {
            const itemsResp = await fetch(`${DELIVERY_API_URL}/${pedidoId}/itens`);
            if (itemsResp.ok) {
                const items = await itemsResp.json();
                if (items && items.length > 0) {
                    itemsText = "\n\n📋 *Itens do Pedido:*\n" + items.map(i => `▫️ ${i.quantidade}x ${i.nome} (R$ ${parseFloat(i.preco).toFixed(2)})`).join('\n');
                }
            }
        } catch(e) {}

        const details = ped.observacao || '';
        
        return `🛍️ *DETALHES DO PEDIDO #${pedidoId}*\n\n📌 *Status Atual:* *${statusText}*\n\n${details}${itemsText}\n\n💵 *Total:* *R$ ${parseFloat(ped.total).toFixed(2)}*\n\nComo posso te ajudar agora?\n\n1️⃣ - Ver Status Atual 🕒\n2️⃣ - Falar com Atendente 👨‍💻\n3️⃣ - Voltar ao Menu Principal ↩️`;
    } catch (e) {
        return null;
    }
}

async function getBotTexts() {
    try {
        const baseUrl = DELIVERY_API_URL.replace('/pedidos', '');
        const res = await fetch(`${baseUrl}/bot-responses`);
        if (res.ok) {
            const data = await res.json();
            if (Object.keys(data).length > 0) return data;
        }
    } catch(e) {}
    return {
        welcome: "Olá {nome}! 👋 Seja muito bem-vindo ao *GuGA Bebidas*! 🍻\n\nComo podemos deixar o seu dia melhor hoje?\n\n1️⃣ - Ver nosso Cardápio 📋\n2️⃣ - Fazer um Pedido agora 🛵\n3️⃣ - Ver Promoções do Dia 🤑\n4️⃣ - Endereço e Horários 📍\n5️⃣ - Falar com um Atendente 👨‍💻\n6️⃣ - Acompanhar Pedido Delivery 🛵\n\n_Basta digitar o número da opção desejada._",
        delivery: "Olá {nome}! 👋\n\nIdentificamos que você tem um pedido ativo conosco! 🛵🍔\n\nComo posso te ajudar agora?\n\n1️⃣ - Ver Status Atual 🕒\n2️⃣ - Falar com Atendente 👨‍💻\n3️⃣ - Voltar ao Menu Principal ↩️",
        menu1: "📋 *NOSSO CARDÁPIO DIGITAL*\n\nExplore todas as nossas bebidas e delícias diretamente pelo link abaixo:\n🔗 https://garconnexpress.vercel.app/delivery\n\n_Dê uma olhadinha e escolha o seu preferido!_ 😋",
        menu2: "🛵 *FAZER UM PEDIDO AGORA*\n\nJá escolheu? Então não perca tempo! Peça agora pelo nosso sistema de Delivery:\n🔗 https://garconnexpress.vercel.app/delivery\n\n💡 *Dica:* Seus dados ficam salvos para o próximo pedido ser ainda mais rápido!",
        menu3: "No momento não temos promoções ativas, mas nossos preços continuam os melhores da região! 😉\n\nConfira tudo aqui: https://garconnexpress.vercel.app/delivery",
        menu4: "📍 *ONDE ESTAMOS E QUANDO ABRIMOS*\n\n🏢 *Endereço:* Rua Demócrito Gracindo, 132 - Ponta Grossa\n\n🕒 *Horário de Funcionamento:*\nTerça a Domingo: das 18h às 02h\n\n_Venha nos visitar ou peça no conforto do seu sofá!_ 🛵🍻",
        menu5: "👨‍💻 *ATENDIMENTO HUMANO*\n\nEntendi! Já avisei a nossa equipe. Um de nossos atendentes falará com você em instantes.\n\n_Por favor, aguarde um momento..._",
        delivery_opt1: "🚚 *ACOMPANHAMENTO DO PEDIDO #{pId}*\n\nOlá ${pushName}, identificamos o seu pedido em nosso sistema! 🔍\n\n📌 *Status Atual:* *{status}*\n\n💡 *Dica:* Fique tranquilo(a), te avisaremos assim que ele sair para entrega! 🛵💨",
        delivery_opt2: "👨‍💻 *ATENDIMENTO HUMANO*\n\nEntendido! Já acionei nossa equipe. Um de nossos atendentes falará com você em instantes para tirar suas dúvidas ou resolver qualquer problema. 💬\n\n⏳ *Tempo médio de espera:* 2 a 5 minutos.\n\n_Por favor, aguarde um momento..._",
        store_closed: "Olá {nome}! No momento estamos *FECHADOS* 🌙\n\n⏰ *Horário de Funcionamento:*\nTerça a Domingo: das 18h às 02h\n\n🏠 *Endereço:* Rua Demócrito Gracindo, 132 - Ponta Grossa\n\n_Aguardamos seu pedido em breve!_ 🛵"
    };
}

function normalizeJid(jid) {
    if (!jid || !jid.includes('@s.whatsapp.net')) return jid;
    let num = jid.split('@')[0];
    num = num.replace(/\D/g, '');
    
    // Se o número tiver 10 ou 11 dígitos (sem 55) assume Brasil
    if (!num.startsWith('55') && (num.length === 10 || num.length === 11)) {
        num = '55' + num;
    }
    return num + '@s.whatsapp.net';
}

function getCounterpartJid(jid) {
    if (!jid || !jid.includes('@s.whatsapp.net')) return null;
    const normalized = normalizeJid(jid);
    const num = normalized.split('@')[0];
    if (!num.startsWith('55')) return null;
    if (num.length === 13) {
        const ddd = num.substring(2, 4);
        const rest = num.substring(5);
        return `55${ddd}${rest}@s.whatsapp.net`;
    } else if (num.length === 12) {
        const ddd = num.substring(2, 4);
        const rest = num.substring(4);
        return `55${ddd}9${rest}@s.whatsapp.net`;
    }
    return null;
}

function findExistingChatJid(jid, chats) {
    if (!chats) return normalizeJid(jid);
    const normalized = normalizeJid(jid);
    if (chats[normalized]) return normalized;
    const counterpart = getCounterpartJid(normalized);
    if (counterpart && chats[counterpart]) return counterpart;
    
    // Procura por mapeamentos de LID/Telefone persistidos no banco
    if (db) {
        const phoneToLid = db.get('phoneToLid').value() || {};
        const lidToPhone = db.get('lidToPhone').value() || {};
        
        // Se for um JID de telefone, tenta converter para o LID mapeado se este existir no chats
        const mappedLid = phoneToLid[normalized] || phoneToLid[counterpart];
        if (mappedLid && chats[mappedLid]) return mappedLid;
        
        // Se for um JID de LID, converte OBRIGATORIAMENTE para o telefone se o mapeamento existir
        const mappedPhone = lidToPhone[normalized];
        if (mappedPhone) {
            return mappedPhone; // Retorna o telefone sempre, independente de já ter mensagens
        }
    }
    return normalized;
}

async function saveJidMapping(phoneJid, lidJid) {
    if (!db || !phoneJid || !lidJid || phoneJid === lidJid) return;
    const normPhone = normalizeJid(phoneJid);
    const normLid = lidJid.trim();
    
    const phoneToLid = db.get('phoneToLid').value() || {};
    const lidToPhone = db.get('lidToPhone').value() || {};
    
    let changed = false;
    if (phoneToLid[normPhone] !== normLid) {
        phoneToLid[normPhone] = normLid;
        changed = true;
    }
    if (lidToPhone[normLid] !== normPhone) {
        lidToPhone[normLid] = normPhone;
        changed = true;
    }
    
    if (changed) {
        await db.set('phoneToLid', phoneToLid).write();
        await db.set('lidToPhone', lidToPhone).write();
        console.log(`🔗 [JID Mapping] Vinculado: ${normPhone} ↔ ${normLid}`);
    }
}

function getSendingJid(jid) {
    if (!jid) return jid;
    const normalized = normalizeJid(jid);
    
    // Se for LID, ou grupo, ou transmissão, usa o próprio
    if (normalized.endsWith('@lid') || normalized.includes('@g.us') || normalized.includes('@broadcast')) {
        return normalized;
    }
    
    if (db) {
        const phoneToLid = db.get('phoneToLid').value() || {};
        const counterpart = getCounterpartJid(normalized);
        const mappedLid = phoneToLid[normalized] || (counterpart ? phoneToLid[counterpart] : null);
        if (mappedLid && mappedLid !== 'undefined') {
            return mappedLid;
        }
    }
    return normalized;
}

async function mergeDuplicateChats() {
    if (!db) return;
    console.log("🧹 [Merge] Iniciando varredura para mesclar chats duplicados...");
    const chats = db.get('chats').value() || {};
    const keys = Object.keys(chats);
    let changed = false;

    // 1. Normaliza as chaves removendo a falta de 55
    for (const key of keys) {
        if (!chats[key]) continue;
        const normalizedKey = normalizeJid(key);
        if (normalizedKey !== key) {
            console.log(`🧹 [Merge] Normalizando chave de chat de ${key} para ${normalizedKey}`);
            if (chats[normalizedKey]) {
                const oldMessages = chats[key].messages || [];
                const newMessages = chats[normalizedKey].messages || [];
                const combined = [...newMessages, ...oldMessages];
                const uniqueMsgs = [];
                const seenIds = new Set();
                combined.forEach(m => {
                    if (m && m.id && !seenIds.has(m.id)) {
                        seenIds.add(m.id);
                        uniqueMsgs.push(m);
                    }
                });
                uniqueMsgs.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
                
                chats[normalizedKey].messages = uniqueMsgs;
                chats[normalizedKey].unreadCount = (chats[normalizedKey].unreadCount || 0) + (chats[key].unreadCount || 0);
                if (chats[key].atendimentoManual) chats[normalizedKey].atendimentoManual = true;
                chats[normalizedKey].lastUpdate = Math.max(chats[normalizedKey].lastUpdate || 0, chats[key].lastUpdate || 0);
            } else {
                chats[normalizedKey] = chats[key];
            }
            delete chats[key];
            changed = true;
        }
    }

    // 2. Mescla contrapartes de 8/9 dígitos
    const currentKeys = Object.keys(chats);
    for (const key of currentKeys) {
        if (!chats[key]) continue;
        const counterpart = getCounterpartJid(key);
        if (counterpart && chats[counterpart] && key !== counterpart) {
            const countKey = (chats[key].messages || []).length;
            const countCounterpart = (chats[counterpart].messages || []).length;
            
            const keepKey = countKey >= countCounterpart ? key : counterpart;
            const mergeKey = keepKey === key ? counterpart : key;
            
            console.log(`🧹 [Merge] Mesclando chat duplicado ${mergeKey} em ${keepKey}`);
            
            const oldMessages = chats[mergeKey].messages || [];
            const newMessages = chats[keepKey].messages || [];
            const combined = [...newMessages, ...oldMessages];
            const uniqueMsgs = [];
            const seenIds = new Set();
            combined.forEach(m => {
                if (m && m.id && !seenIds.has(m.id)) {
                    seenIds.add(m.id);
                    uniqueMsgs.push(m);
                }
            });
            uniqueMsgs.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
            
            chats[keepKey].messages = uniqueMsgs;
            chats[keepKey].unreadCount = (chats[keepKey].unreadCount || 0) + (chats[mergeKey].unreadCount || 0);
            if (chats[mergeKey].atendimentoManual) chats[keepKey].atendimentoManual = true;
            chats[keepKey].lastUpdate = Math.max(chats[keepKey].lastUpdate || 0, chats[mergeKey].lastUpdate || 0);
            
            delete chats[mergeKey];
            changed = true;
        }
    }

    // 3. Mescla chats baseados no mapeamento phoneToLid (Consolida Chats de telefone com LID)
    const phoneToLid = db.get('phoneToLid').value() || {};
    const keysForLidMerge = Object.keys(chats);
    for (const key of keysForLidMerge) {
        if (!chats[key]) continue;
        const targetLid = phoneToLid[key];
        if (targetLid && chats[targetLid] && key !== targetLid) {
            console.log(`🧹 [Merge] Mesclando chat de telefone ${key} no chat de LID ${targetLid}`);
            const oldMessages = chats[key].messages || [];
            const newMessages = chats[targetLid].messages || [];
            const combined = [...newMessages, ...oldMessages];
            const uniqueMsgs = [];
            const seenIds = new Set();
            combined.forEach(m => {
                if (m && m.id && !seenIds.has(m.id)) {
                    seenIds.add(m.id);
                    uniqueMsgs.push(m);
                }
            });
            uniqueMsgs.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
            
            chats[targetLid].messages = uniqueMsgs;
            chats[targetLid].unreadCount = (chats[targetLid].unreadCount || 0) + (chats[key].unreadCount || 0);
            if (chats[key].atendimentoManual) chats[targetLid].atendimentoManual = true;
            chats[targetLid].lastUpdate = Math.max(chats[targetLid].lastUpdate || 0, chats[key].lastUpdate || 0);
            
            delete chats[key];
            changed = true;
        }
    }

    if (changed) {
        await db.set('chats', chats).write();
        console.log("✅ [Merge] Mesclagem de chats duplicados concluída!");
    } else {
        console.log("✅ [Merge] Nenhum chat duplicado pendente de mesclagem.");
    }
}


async function saveMessage(jid, msg, name = "") {
    if (!jid || jid.includes('@newsletter')) return false;
    const chats = db.get('chats').value() || {};

    // Garante que o timestamp de envio/recebimento existe no objeto da mensagem
    if (!msg.timestamp) {
        msg.timestamp = Date.now();
    }

    // REGRA DE OURO: Identifica se é o próprio robô falando consigo mesmo
    const myJid = sock?.user?.id?.split(':')[0]?.split('@')[0];
    const isSelf = myJid && jid.includes(myJid);

    const targetJid = isSelf ? jid : findExistingChatJid(jid, chats);

    if (!chats[targetJid]) {
        chats[targetJid] = { name: targetJid.split('@')[0], messages: [], unreadCount: 0, lastUpdate: Date.now(), estado: 'normal' };
    }

    if (isSelf) {
        chats[targetJid].name = "Notificações Meu zap 🔔";
    } else if (chats[targetJid].isSystemNotification) {
        // Trava o nome se for o número de notificações
    } else if (name && name !== "Voce" && name !== "Robo") {
        const cleanName = name.replace(/\D/g, '');
        const isPhone = cleanName && cleanName.length >= 8;
        if (!isPhone) {
            chats[targetJid].name = name;
            chats[targetJid].isOfficialName = true;
        } else {
            if (!chats[targetJid].name || chats[targetJid].name === targetJid.split('@')[0]) {
                chats[targetJid].name = name;
            }
        }
    }

    chats[targetJid].hidden = false; // Garante que a conversa reapareça se chegar ou for enviada uma nova mensagem
    chats[targetJid].lastUpdate = Date.now();
    if (chats[targetJid].messages.some(m => m.id === msg.id)) return false;

    if (!msg.fromMe || isSelf) chats[targetJid].unreadCount = (chats[targetJid].unreadCount || 0) + 1;
    chats[targetJid].messages.push(msg);
    if (chats[targetJid].messages.length > 100) chats[targetJid].messages.shift();
    await db.set('chats', chats).write();
    return true;
}

function isStoreOpen() {
    if (!db) return true;
    const settings = db.get('settings').value() || {};
    const rawValue = settings.caixaFechado;

    // Normalização robusta: Assume 'aberto' como padrão
    let status = "aberto";
    if (rawValue === 'fechado' || rawValue === true || rawValue === 'true' || rawValue === '1') {
        status = "fechado";
    }

    const isOpen = status === 'aberto';
    console.log(`🏪 [Caixa] Status no DB: "${rawValue}" | Loja Aberta: ${isOpen ? 'SIM' : 'NÃO'}`);
    
    return isOpen;
}

io.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (token !== BOT_SECRET) {
        console.warn(`⚠️ [Socket] Conexão rejeitada de IP ${socket.handshake.address}. Token recebido: "${token}"`);
        return next(new Error('Authentication error'));
    }
    next();
});

io.on('connection', (socket) => {
    socket.emit('status', buildStatusPayload());
    if (lastQr && statusConexao === 'AGUARDANDO QR') socket.emit('qr', lastQr);
    socket.on('request_qr', (data) => {
        requestWhatsAppQrOrReconnect('painel_socket', !!(data && data.force));
    });
    if (db) {
        socket.emit('history', db.get('chats').value());
        
        // Normaliza o status para o Painel Visual (Aberto ou Fechado)
        const rawStatus = db.get('settings').value()?.caixaFechado;
        const currentStatus = String(rawStatus || 'aberto').toLowerCase().trim();
        let normalized = "aberto";
        if (currentStatus === 'fechado' || currentStatus === 'true' || currentStatus === '1') normalized = 'fechado';
        
        socket.emit('status_caixa', normalized);
    }

    socket.on('send_msg', async (data) => {
        try {
            console.log(`✉️ [Socket] Recebida solicitação de envio de mensagem para: ${data.number}`);
            let jid = data.number;
            if (!jid.includes('@')) jid = jid.replace(/\D/g, '') + '@s.whatsapp.net';
            
            const targetJid = findExistingChatJid(jid, db.get('chats').value() || {});
            
            console.log(`📤 [WhatsApp] Enviando mensagem de texto para JID: ${jid}...`);
            const s = await sendHumanizedMessage(jid, { text: data.text });
            if (s) {
                console.log(`✅ [WhatsApp] Mensagem de texto enviada com sucesso para ${jid}`);
                const rObj = { 
                    id: s.key.id, 
                    text: data.text, 
                    fromMe: true, 
                    time: getFormattedTime(), 
                    sender: sock?.user?.id ? (sock.user.id.split(':')[0] + '@s.whatsapp.net') : jid, 
                    pushName: "Voce",
                    timestamp: Date.now()
                };
                await saveMessage(targetJid, rObj, "Voce");
                io.emit('new_msg', { jid: targetJid, ...rObj });
            } else {
                console.warn(`⚠️ [WhatsApp] Falha ao enviar ou bot desconectado para ${jid}`);
            }
        } catch (e) {
            console.error(`❌ [WhatsApp] Erro ao enviar mensagem para ${data.number}:`, e.message);
        }
    });

    socket.on('send_image', async (data) => {
        try {
            if (!data?.number || !data?.image) return;
            if (!sock || statusConexao !== 'CONECTADO') {
                return socket.emit('send_error', { error: 'WhatsApp desconectado' });
            }
            let jid = data.number;
            if (!jid.includes('@')) jid = jid.replace(/\D/g, '') + '@s.whatsapp.net';
            const targetJid = findExistingChatJid(jid, db?.get('chats')?.value() || {});

            const { buffer, ext } = parseBase64Image(data.image);
            const s = await sendHumanizedMessage(jid, { image: buffer });
            if (!s) return;
            const msgId = s?.key?.id || `sent-${Date.now()}`;
            const imageUrl = persistMediaBuffer(buffer, `img-sent-${sanitizeFileId(msgId)}.${ext}`);
            const rObj = {
                id: msgId,
                text: '🖼️ Imagem',
                fromMe: true,
                time: getFormattedTime(),
                sender: getBotSenderId(),
                pushName: "Robô 🤖",
                imageUrl,
                timestamp: Date.now()
            };
            if (db) await saveMessage(targetJid, rObj, "Robo");
            io.emit('new_msg', { jid: targetJid, ...rObj });
        } catch (err) {
            console.error('❌ [WhatsApp] Erro ao enviar imagem:', err.message);
            socket.emit('send_error', { error: err.message });
        }
    });

    socket.on('send_audio', async (data) => {
        try {
            if (!data?.number || !data?.audio) return;
            if (!sock || statusConexao !== 'CONECTADO') {
                return socket.emit('send_error', { error: 'WhatsApp desconectado' });
            }
            let jid = data.number;
            if (!jid.includes('@')) jid = jid.replace(/\D/g, '') + '@s.whatsapp.net';
            const targetJid = findExistingChatJid(jid, db?.get('chats')?.value() || {});

            const buffer = Buffer.from(data.audio.split(';base64,').pop(), 'base64');
            const s = await sendHumanizedMessage(jid, { audio: buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true });
            if (!s) return;
            const msgId = s?.key?.id || `sent-${Date.now()}`;
            const audioUrl = persistMediaBuffer(buffer, `audio-sent-${sanitizeFileId(msgId)}.ogg`);

            const rObj = {
                id: msgId,
                text: '🎵 Áudio',
                fromMe: true,
                time: getFormattedTime(),
                sender: getBotSenderId(),
                pushName: "Robô 🤖",
                audioUrl,
                timestamp: Date.now()
            };
            if (db) await saveMessage(targetJid, rObj, "Robo");
            io.emit('new_msg', { jid: targetJid, ...rObj });
        } catch (err) {
            console.error('❌ [WhatsApp] Erro ao enviar áudio:', err.message);
            socket.emit('send_error', { error: err.message });
        }
    });

    socket.on('delete_msg', async (data) => {
        const { jid, id, fromMe } = data;
        console.log(`🗑️ [Deletar Mensagem] Solicitado deletar mensagem ${id} do chat ${jid}`);
        
        if (db && jid && id) {
            const chats = db.get('chats').value() || {};
            const chat = chats[jid];
            if (chat && chat.messages) {
                const initialLen = chat.messages.length;
                chat.messages = chat.messages.filter(m => m.id !== id);
                
                if (chat.messages.length !== initialLen) {
                    await db.set('chats', chats).write();
                    console.log(`✅ [Deletar Mensagem] Mensagem ${id} removida do banco.`);
                    
                    io.emit('msg_deleted', { jid, id });
                    
                    try {
                        if (sock) {
                            const sendingJid = getSendingJid(jid);
                            await sock.sendMessage(sendingJid, {
                                delete: {
                                    remoteJid: sendingJid,
                                    fromMe: !!fromMe,
                                    id: id
                                }
                            });
                            console.log(`📤 [WhatsApp] Mensagem ${id} revogada com sucesso no WhatsApp.`);
                        }
                    } catch (e) {
                        console.error('❌ Erro ao apagar mensagem no WhatsApp:', e.message);
                    }
                }
            }
        }
    });

    socket.on('mark_seen', async (rawJid) => {
        if (db) {
            const chats = db.get('chats').value() || {};
            const jid = findExistingChatJid(rawJid, chats);
            if (chats[jid]) {
                chats[jid].unreadCount = 0;
                await db.set('chats', chats).write();
                io.emit('status_atendimento', { jid, atendimentoManual: !!chats[jid].atendimentoManual, unreadCount: 0 });
            }
        }
    });

    socket.on('toggle_atendimento', async (data) => {
        const { jid: rawJid, status } = data;
        if (db) {
            const chats = db.get('chats').value() || {};
            const jid = findExistingChatJid(rawJid, chats);
            if (!chats[jid]) chats[jid] = { name: jid.split('@')[0], messages: [], unreadCount: 0 };
            chats[jid].atendimentoManual = status;
            await db.set('chats', chats).write();
            io.emit('status_atendimento', { jid, atendimentoManual: status });
        }
    });

    socket.on('toggle_caixa', async (status) => {
        if (db) {
            let normalized = "aberto";
            const val = String(status).toLowerCase().trim();

            if (val === 'fechado' || val === 'true' || val === '1') {
                normalized = 'fechado';
            }

            console.log(`👆 [Painel] Solicitada alteração do Caixa para: ${normalized.toUpperCase()}`);
            await db.get('settings').set('caixaFechado', normalized).write();

            // Emite o status normalizado para todos
            io.emit('status_caixa', normalized);

            // Também emite um log para o console do servidor
            const effectivelyOpen = isStoreOpen();
            console.log(`🏪 [Caixa] Novo status: ${normalized.toUpperCase()} | Funcionando agora: ${effectivelyOpen ? 'SIM' : 'NÃO'}`);
        }
    });

    socket.on('rename_chat', async (data) => {
        const { jid: rawJid, name } = data;
        if (db && rawJid && name) {
            const chats = db.get('chats').value() || {};
            const jid = findExistingChatJid(rawJid, chats);
            if (!chats[jid]) {
                chats[jid] = { name: name, messages: [], unreadCount: 0, lastUpdate: Date.now(), estado: 'normal', isOfficialName: true };
            } else {
                chats[jid].name = name;
                chats[jid].isOfficialName = true;
            }
            chats[jid].isSystemNotification = true;
            await db.set('chats', chats).write();
            io.emit('chat_renamed', { jid, name });
        }
    });

    socket.on('pin_chat', async (data) => {
        try {
            if (!data || !data.jid) return;
            const chats = db ? (db.get('chats').value() || {}) : {};
            const jid = findExistingChatJid(data.jid, chats);
            const pinState = data.unpin ? false : true;

            // 1. Atualização e broadcast imediatos (0ms de atraso para o painel)
            if (db && chats[jid]) {
                chats[jid].isPinned = pinState;
                await db.set('chats', chats).write();
                io.emit('chat_renamed', { jid: jid, name: chats[jid].name, isPinned: pinState });
            }

            console.log(pinState ? `📌 Conversa fixada no painel: ${jid}` : `📍 Conversa desfixada no painel: ${jid}`);

            // 2. Sincronização assíncrona com o WhatsApp em segundo plano
            if (sock && statusConexao === 'CONECTADO') {
                const sendingJid = getSendingJid(jid);
                sock.chatModify({ pin: pinState }, sendingJid).then(() => {
                    console.log(`✅ [WhatsApp] Sincronização de fixação confirmada para ${sendingJid}`);
                }).catch(async (error) => {
                    console.error('❌ Erro ao modificar fixação no WhatsApp:', error.message);
                    // Se falhar no WhatsApp (ex: limite de 3 conversas fixadas atingido)
                    if (db && chats[jid]) {
                        chats[jid].isPinned = !pinState;
                        await db.set('chats', chats).write();
                        io.emit('chat_renamed', { jid: jid, name: chats[jid].name, isPinned: !pinState });
                    }
                    socket.emit('pin_error', { 
                        jid, 
                        message: 'Aviso: O WhatsApp permite no máximo 3 conversas fixadas ao mesmo tempo.' 
                    });
                });
            }
        } catch (error) {
            console.error('❌ Erro ao processar pin_chat:', error.message);
        }
    });

    socket.on('delete_chat', async (rawJid) => {
        if (db) {
            const chats = db.get('chats').value() || {};
            const jid = findExistingChatJid(rawJid, chats);
            delete chats[jid];
            await db.set('chats', { ...chats }).write();
            io.emit('chat_deleted', jid);
        }
    });

    socket.on('hide_chat', async (data) => {
        if (db) {
            const rawJid = typeof data === 'string' ? data : data.jid;
            const hidden = typeof data === 'object' && typeof data.hidden !== 'undefined' ? data.hidden : true;
            
            const chats = db.get('chats').value() || {};
            const jid = findExistingChatJid(rawJid, chats);
            if (chats[jid]) {
                chats[jid].hidden = hidden;
                await db.set('chats', chats).write();
                if (hidden) {
                    io.emit('chat_hidden', jid);
                } else {
                    io.emit('chat_unhidden', jid);
                }
            }
        }
    });
});

const WA_VERSION_CACHE_TTL_MS = 60 * 60 * 1000;
const RECONNECT_MIN_DELAY_MS = 3000;
const RECONNECT_MAX_DELAY_MS = 60000;
const QR_RETRY_DELAY_MS = 4000;
let cachedWaVersion = null;
let cachedWaVersionAt = 0;
let forceWaVersionRefresh = false;
let isConnectingWhatsApp = false;
let reconnectTimer = null;
let reconnectAttempt = 0;
let qrTimeoutCycles = 0;
let activePairHasCreds = false;
let pendingManualQrRequest = false;
let connectStep = 'idle';
let lastDisconnectCode = null;
let lastConnectError = null;
let activeSocketToken = 0;

/** Resolves the live WhatsApp Web client version with short timeouts so QR generation never stalls. */
async function resolveWhatsAppVersion(baileysMod, forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedWaVersion && (now - cachedWaVersionAt) < WA_VERSION_CACHE_TTL_MS) {
        return cachedWaVersion;
    }

    const fallbackVersion = baileysMod.DEFAULT_CONNECTION_CONFIG?.version || [2, 3000, 1056491763];

    if (typeof baileysMod.fetchLatestWaWebVersion === 'function') {
        try {
            const res = await Promise.race([
                baileysMod.fetchLatestWaWebVersion({ signal: AbortSignal.timeout(2500) }),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout WA Web version (2.5s)')), 2600))
            ]);
            if (res?.isLatest && Array.isArray(res.version)) {
                cachedWaVersion = res.version;
                cachedWaVersionAt = Date.now();
                console.log(`🌐 [WhatsApp] Versão WA Web obtida: ${res.version.join('.')}`);
                return cachedWaVersion;
            }
            if (res?.error) {
                console.warn('⚠️ [WhatsApp] Falha ao buscar versão WA Web:', res.error?.message || String(res.error));
            }
        } catch (err) {
            console.warn('⚠️ [WhatsApp] Erro ao consultar versão WA Web:', err.message);
        }
    }

    if (typeof baileysMod.fetchLatestBaileysVersion === 'function') {
        try {
            const res = await Promise.race([
                baileysMod.fetchLatestBaileysVersion({ signal: AbortSignal.timeout(2500) }),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout Baileys version (2.5s)')), 2600))
            ]);
            if (Array.isArray(res?.version)) {
                cachedWaVersion = res.version;
                cachedWaVersionAt = Date.now();
                console.log(`📦 [WhatsApp] Usando versão Baileys (${res.isLatest ? 'latest' : 'fallback'}): ${res.version.join('.')}`);
                return cachedWaVersion;
            }
        } catch (err) {
            console.warn('⚠️ [WhatsApp] Erro em fetchLatestBaileysVersion:', err.message);
        }
    }

    cachedWaVersion = fallbackVersion;
    cachedWaVersionAt = Date.now();
    console.log(`📦 [WhatsApp] Usando versão padrão embutida: ${fallbackVersion.join('.')}`);
    return fallbackVersion;
}

/** Computes bounded exponential backoff delay (ms) between reconnect attempts. */
function calculateReconnectDelay(attempt, reason) {
    const step = Math.max(0, attempt - 1);
    const baseDelay = reason === 405 ? 5000 : RECONNECT_MIN_DELAY_MS;
    return Math.min(RECONNECT_MAX_DELAY_MS, baseDelay * Math.pow(2, Math.min(step, 5)));
}

/** Classifies a disconnect reason: expired QRs regenerate automatically in 4s without 48s escalation. */
function decideReconnectAction({ reason, message = '', hasPairedCreds = false, currentQrCycles = 0, currentReconnectAttempt = 0, loggedOutCode = 401, restartRequiredCode = 515 }) {
    const errMsg = String(message || '');
    if (reason === loggedOutCode) {
        return { action: 'clear_and_restart', delayMs: 2000, nextQrCycles: 0, nextAttempt: 0, refreshWaVersion: false };
    }
    if (reason === restartRequiredCode || reason === 515) {
        return { action: 'reconnect', delayMs: 1000, nextQrCycles: 0, nextAttempt: 0, refreshWaVersion: false };
    }

    const isQrTimeout = (reason === 408 && /QR refs attempts ended/i.test(errMsg)) || (!hasPairedCreds && reason === 408);
    if (isQrTimeout) {
        return { action: 'reconnect', delayMs: QR_RETRY_DELAY_MS, nextQrCycles: currentQrCycles + 1, nextAttempt: 0, refreshWaVersion: false };
    }

    const nextAttempt = currentReconnectAttempt + 1;
    const delayMs = calculateReconnectDelay(nextAttempt, reason);
    return {
        action: 'reconnect',
        delayMs,
        nextQrCycles: currentQrCycles,
        nextAttempt,
        refreshWaVersion: reason === 405
    };
}

/** Destroys previous Baileys socket with a strict 1s timeout so ws.close() can never deadlock reconnects. */
async function destroyCurrentSocket() {
    const oldSock = sock;
    sock = null;
    if (!oldSock) return;
    for (const evName of ['connection.update', 'creds.update', 'messages.upsert', 'contacts.upsert', 'contacts.update']) {
        try { oldSock.ev?.removeAllListeners?.(evName); } catch (_) {}
    }
    try {
        // Força fechamento imediato do WebSocket subjacente antes de aguardar destroy()
        oldSock.ws?.socket?.terminate?.();
    } catch (_) {}
    try {
        const closeOp = typeof oldSock.destroy === 'function'
            ? oldSock.destroy()
            : (typeof oldSock.end === 'function' ? oldSock.end() : Promise.resolve());
        await Promise.race([
            Promise.resolve(closeOp).catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, 1000))
        ]);
    } catch (_) {}
}

function scheduleReconnect(delayMs) {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectToWhatsApp().catch((err) => {
            console.error('❌ [WhatsApp] Erro ao reconectar:', err.message);
        });
    }, delayMs);
}

/** Immediately triggers a fresh QR generation or reconnect without deadlocking on busy sockets. */
function requestWhatsAppQrOrReconnect(source = 'manual', forceRestart = false) {
    if (statusConexao === 'CONECTADO' && sock) return false;
    if (!forceRestart && statusConexao === 'AGUARDANDO QR' && lastQr && sock) {
        return false;
    }
    if (isConnectingWhatsApp) {
        pendingManualQrRequest = true;
        return true;
    }
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    qrTimeoutCycles = 0;
    reconnectAttempt = 0;
    lastQr = null;
    console.log(`🔄 [WhatsApp] Iniciando geração de QR/reconexão imediata (origem: ${source}, force: ${forceRestart})`);
    scheduleReconnect(50);
    return true;
}

async function connectToWhatsApp() {
    if (isConnectingWhatsApp) {
        scheduleReconnect(1000);
        return;
    }
    isConnectingWhatsApp = true;
    const socketToken = ++activeSocketToken;
    connectStep = 'destroying_old_socket';
    lastConnectError = null;

    try {
        await destroyCurrentSocket();
        connectStep = 'loading_baileys';
        const baileysMod = await getBaileysModule();
        const { default: makeWASocket, DisconnectReason, Browsers } = baileysMod;
        connectStep = 'resolving_wa_version';
        const version = await resolveWhatsAppVersion(baileysMod, forceWaVersionRefresh);
        forceWaVersionRefresh = false;

        connectStep = 'loading_postgres_auth';
        let authResult;
        try {
            authResult = await usePostgresAuthState();
        } catch (pgErr) {
            console.error('❌ [PostgreSQL] Falha ao carregar sessão zap_session:', pgErr.message);
            throw pgErr;
        }
        const { state, saveCreds } = authResult;
        activePairHasCreds = !!(state?.creds?.me?.id);
        connectStep = activePairHasCreds ? 'opening_paired_socket' : 'opening_qr_socket';

        const currentSock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'error' }),
            browser: Browsers.appropriate('Painel Zap'),
            syncFullHistory: false
        });
        sock = currentSock;

        currentSock.ev.on('creds.update', saveCreds);

        currentSock.ev.on('connection.update', async (update) => {
            if (socketToken !== activeSocketToken) return;
            const { connection, lastDisconnect, qr } = update;
            if (qr) {
                console.log('📸 [WhatsApp] Novo QR Code gerado!');
                qrcodeTerminal.generate(qr, { small: true });
                connectStep = 'qr_ready';
                lastConnectError = null;
                statusConexao = "AGUARDANDO QR";
                QRCode.toDataURL(qr).then(url => {
                    if (socketToken === activeSocketToken && statusConexao === "AGUARDANDO QR") {
                        lastQr = url;
                        io.emit('qr', url);
                    }
                }).catch(() => {});
                io.emit('status', buildStatusPayload());
            }
            if (connection === 'open') {
                reconnectAttempt = 0;
                qrTimeoutCycles = 0;
                activePairHasCreds = true;
                forceWaVersionRefresh = false;
                connectStep = 'open';
                lastDisconnectCode = null;
                lastConnectError = null;
                statusConexao = "CONECTADO";
                lastQr = null;
                io.emit('qr', null);
                io.emit('status', buildStatusPayload());
                console.log('✅ Bot CONECTADO e Pronto!');
            }
            if (connection === 'close') {
                const reason = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode;
                const message = lastDisconnect?.error?.message || '';
                console.log('❌ Conexão fechada. Motivo:', reason, message ? `(${message})` : '');
                if (sock === currentSock) {
                    sock = null;
                }
                const currentlyPaired = activePairHasCreds || !!(currentSock?.authState?.creds?.me?.id);
                lastDisconnectCode = reason || null;
                lastConnectError = message || (reason ? `Conexão encerrada (${reason})` : null);
                connectStep = `closed_${reason || 'unknown'}`;
                lastQr = null;
                statusConexao = "DESCONECTADO";
                io.emit('qr', null);

                const decision = decideReconnectAction({
                    reason,
                    message,
                    hasPairedCreds: currentlyPaired,
                    currentQrCycles: qrTimeoutCycles,
                    currentReconnectAttempt: reconnectAttempt,
                    loggedOutCode: DisconnectReason.loggedOut,
                    restartRequiredCode: DisconnectReason.restartRequired
                });
                qrTimeoutCycles = decision.nextQrCycles;
                reconnectAttempt = decision.nextAttempt;
                if (decision.refreshWaVersion) {
                    forceWaVersionRefresh = true;
                    cachedWaVersion = null;
                    cachedWaVersionAt = 0;
                }

                io.emit('status', buildStatusPayload());

                if (decision.action === 'clear_and_restart') {
                    activePairHasCreds = false;
                    clearPostgresSession().finally(() => {
                        const localDir = getLocalAuthDir();
                        if (fs.existsSync(localDir)) fs.rmSync(localDir, { recursive: true, force: true });
                        scheduleReconnect(decision.delayMs);
                    });
                } else {
                    console.log(`🔄 [WhatsApp] Reconectando automaticamente em ${Math.round(decision.delayMs / 1000)}s (tentativa ${reconnectAttempt || qrTimeoutCycles || 1})...`);
                    scheduleReconnect(decision.delayMs);
                }
            }
        });

        currentSock.ev.on('contacts.upsert', async (contacts) => {
            if (contacts?.length) {
                console.log(`📇 [WhatsApp] ${contacts.length} contato(s) sincronizado(s).`);
            }
        });

        currentSock.ev.on('contacts.update', async (contacts) => {
            if (contacts?.length) {
                console.log(`📇 [WhatsApp] ${contacts.length} contato(s) atualizado(s).`);
            }
        });

        currentSock.ev.on('messages.upsert', async (m) => {
            try {
                const msg = m?.messages?.[0];
                if (!msg || !msg.message || !msg.key?.remoteJid) return;
                const rawJid = msg.key.remoteJid;

                if (rawJid.includes('@lid')) {
                    const altJid = msg.key.remoteJidAlt || msg.key.participantAlt;
                    if (altJid && altJid.includes('@s.whatsapp.net')) {
                        console.log(`🔗 [LID] ${rawJid} mapeado para ${altJid} automaticamente!`);
                        await saveJidMapping(altJid, rawJid);
                    }
                }

        // Converte o JID pro mapeamento mais recente para unificar no DB
        const chatsRef = db ? db.get('chats').value() || {} : {};
        const jid = findExistingChatJid(rawJid, chatsRef);

        // IGNORA GRUPOS, LISTAS DE TRANSMISSÃO E STATUS
        if (jid === 'status@broadcast' || jid.includes('@g.us') || jid.includes('@broadcast') || jid.startsWith('-')) {
            return;
        }

        const fromMe = msg.key.fromMe;
        const pushName = fromMe ? "Voce" : (msg.pushName || jid.split('@')[0]);
        let text = (msg.message.conversation || msg.message.extendedTextMessage?.text || "").trim();
        
        // Identifica e dá nome para mídias
        if (msg.message.imageMessage) text = "📷 Imagem recebida";
        else if (msg.message.audioMessage) text = "🎵 Áudio recebido";
        else if (msg.message.videoMessage) text = "🎥 Vídeo recebido";
        else if (msg.message.stickerMessage) text = "🏷️ Figurinha recebida";
        else if (msg.message.reactionMessage) return; // Ignora reações invisíveis
        
        // Se após tudo isso ainda for vazio (como um evento de sistema ou protocolo), ignora!
        if (!text) {
            console.log(`[Sistema] Mensagem de protocolo ou vazia ignorada de ${jid}`);
            return;
        }

        let imageUrl = undefined;
        let audioUrl = undefined;

        if (msg.message.imageMessage || msg.message.audioMessage) {
            const isImg = !!msg.message.imageMessage;
            try {
                const { downloadMediaMessage } = await getBaileysModule();
                const buffer = await downloadMediaMessage(
                    msg,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: currentSock.updateMediaMessage }
                );
                const prefix = isImg ? 'img' : 'audio';
                const ext = isImg ? 'jpg' : 'ogg';
                const mediaUrl = persistMediaBuffer(buffer, `${prefix}-${sanitizeFileId(msg.key.id)}.${ext}`);
                if (isImg) {
                    imageUrl = mediaUrl;
                    console.log(`📸 [WhatsApp] Imagem baixada com sucesso: ${imageUrl}`);
                } else {
                    audioUrl = mediaUrl;
                    console.log(`🎵 [WhatsApp] Áudio baixado com sucesso: ${audioUrl}`);
                }
            } catch (err) {
                console.error(`❌ Erro ao baixar ${isImg ? 'imagem' : 'áudio'} do WhatsApp:`, err.message);
            }
        }

        const msgObj = { 
            id: msg.key.id, 
            from: jid, 
            jid: jid, 
            text, 
            fromMe, 
            time: getFormattedTime(msg.messageTimestamp ? msg.messageTimestamp * 1000 : undefined), 
            sender: jid, 
            pushName,
            imageUrl,
            audioUrl
        };
        const targetJid = findExistingChatJid(jid, db.get('chats').value() || {});
        const wasNew = await saveMessage(targetJid, msgObj, pushName);
        if (wasNew) io.emit('new_msg', { ...msgObj, jid: targetJid });

        if (fromMe) return;

        // BLOQUEIO: O robô JAMAIS deve tentar atender ou mandar mensagem de boas-vindas para si mesmo ou para o dono
        const myJid = sock?.user?.id?.split(':')[0]?.split('@')[0];
        const isSelf = myJid && jid.includes(myJid);
        const isAdmin = jid.includes('558293157048');

        if (isSelf || isAdmin) {
            console.log(`🛡️ [Bloqueio] Ignorando fluxo de robô para Admin/Si mesmo: ${jid}`);
            return;
        }

        // --- VERIFICAÇÃO DE STATUS DA LOJA (LOG EM TEMPO REAL) ---
        const storeOpen = isStoreOpen();
        const chats = db.get('chats').value() || {};
        const targetJidState = findExistingChatJid(jid, chats);
        const chatData = chats[targetJidState] || {};
        const hasActiveOrder = chatData.estado === 'delivery' && chatData.activePedidoId;

        // --- TRAVA DE ATENDIMENTO HUMANO (SILÊNCIO TOTAL DO ROBÔ) ---
        if (chatData?.atendimentoManual) {
            console.log(`👤 [Humano] Atendimento manual ativo para ${targetJidState}. Robô em silêncio.`);
            return;
        }

        console.log(`📩 [Mensagem] De: ${jid} (Consolidado: ${targetJidState}) | Loja Aberta: ${storeOpen} | Pedido Ativo: ${!!hasActiveOrder}`);

        if (!storeOpen && !hasActiveOrder) {
            console.log(`🚫 [Bloqueio] Caixa FECHADO. Enviando mensagem de fechamento para ${jid}`);
            const btexts = await getBotTexts();
            const closedMsg = (btexts.store_closed || "Olá! Estamos fechados.").split('{nome}').join(pushName || '');
            const s = await sendHumanizedMessage(jid, { text: closedMsg });
            if (s) {
                const rObj = { id: s.key.id, text: closedMsg, fromMe: true, time: getFormattedTime(), sender: getBotSenderId(), pushName: "Robô 🤖" };
                await saveMessage(jid, rObj, "Robo");
                io.emit('new_msg', { jid, ...rObj });
            }
            return;
        }

        // --- RESPOSTA À PESQUISA DE SATISFAÇÃO ---
        const isSurveyResponse = ['1','2','3','4','5'].includes(text) && chatData.surveyPending;
        
        // Se há uma pesquisa pendente mas o cliente digitou outra coisa, cancelamos a pesquisa e seguimos para o menu normal
        if (chatData.surveyPending && !isSurveyResponse) {
            chatData.surveyPending = false;
            await db.set('chats', chats).write();
            console.log(`📝 [Survey] Cliente ${jid} ignorou a pesquisa. Voltando ao fluxo normal.`);
        }

        if (isSurveyResponse && chatData.estado !== 'delivery') {
            const rating = parseInt(text);
            let thanks = "";
            if (rating >= 4) {
                thanks = "Ficamos muito felizes que você gostou! 😍 Obrigado pela nota máxima! Sua satisfação é o que nos move. Até a próxima! 🍻";
            } else if (rating === 3) {
                thanks = "Obrigado pelo seu feedback! 👍 Vamos trabalhar para que sua próxima experiência seja nota 5. Se tiver alguma sugestão, pode mandar aqui! 📝";
            } else {
                thanks = "Sentimos muito que sua experiência não foi como esperava. 😔 Agradecemos a nota e vamos usar seu feedback para melhorar.";
            }
            
            // Desativa a flag para não entrar em loop no próximo número digitado
            chatData.surveyPending = false;
            await db.set('chats', chats).write();

            const s = await sendHumanizedMessage(jid, { text: thanks });
            if (s) {
                const rObj = { id: s.key.id, text: thanks, fromMe: true, time: getFormattedTime(), sender: getBotSenderId(), pushName: "Robô 🤖" };
                await saveMessage(jid, rObj, "Robo");
                io.emit('new_msg', { jid, ...rObj });
            }
            return;
        }

        const isOrder = text.includes('🛍️ *NOVO PEDIDO - DELIVERY*') || text.includes('🛵 DELIVERY');
        if (isOrder) {
            const pId = (text.match(/#(\d+)/) || [])[1];
            if (pId) {
                const targetJidOrder = findExistingChatJid(jid, chats);
                await db.get('pedidoIdToJid').set(String(pId), targetJidOrder).write();
                chats[targetJidOrder] = chats[targetJidOrder] || { messages: [], unreadCount: 0 };
                chats[targetJidOrder].activePedidoId = pId; 
                chats[targetJidOrder].estado = 'delivery';
                await db.set('chats', chats).write();
                
                const richWelcome = `Olá ${pushName}! 👋\n\n🛍️ *PEDIDO RECEBIDO COM SUCESSO!*\n\nObrigado por escolher o *GuGA Bebidas*. Seu pedido *#${pId}* já caiu em nosso sistema e está na fila de preparo! 🚀\n\n💡 *O que acontece agora?*\nAssim que seu pedido for para a entrega, você será notificado aqui no Zap!\n\n👇 *Opções:* \n1️⃣ - Ver Status Atual 🛵\n2️⃣ - Falar com Atendente 👨‍💻`;
                const s = await sendHumanizedMessage(jid, { text: richWelcome });
                if (s) {
                    const rObj = { id: s.key.id, text: richWelcome, fromMe: true, time: getFormattedTime(), sender: getBotSenderId(), pushName: "Robô 🤖" };
                    await saveMessage(jid, rObj, "Robo");
                    io.emit('new_msg', { jid, ...rObj });
                }
                return;
            }
        }

        // --- CAMADA DE INTELIGÊNCIA: NORMALIZAÇÃO E BUSCA DE IDs ---
        const normalizedText = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        const detectedPedidoId = (text.match(/#?(\d{4,6})/) || [])[1];

        // SE DETECTAR UM ID (#1234), ELE BUSCA O STATUS NA HORA!
        if (detectedPedidoId && !isOrder) {
            console.log(`🧠 [Intelligence] Buscando status para Pedido #${detectedPedidoId} solicitado por ${jid}`);
            try {
                const resp = await fetch(`${DELIVERY_API_URL}/${detectedPedidoId}`);
                if (resp.ok) {
                    const ped = await resp.json();
                    const stMap = { 
                        'recebido': 'Preparando 👨‍🍳', 
                        'preparando': 'Preparando 👨‍🍳', 
                        'pronto': 'Pronto 🥡', 
                        'saiu_entrega': 'A caminho 🛵', 
                        'servido': 'Saiu para Entrega 🛵', 
                        'entregue': 'Entregue 😋', 
                        'aguardando_fechamento': 'Entregue 😋' 
                    };
                    const statusDesc = stMap[ped.status] || ped.status || 'Em processamento... ⏳';
                    const statusReply = await getPedidoResumo(detectedPedidoId, statusDesc, pushName);
                    
                    if (statusReply) {
                        chatData.activePedidoId = detectedPedidoId;
                        chatData.estado = 'delivery';
                        await db.set('chats', chats).write();

                        const s = await sendHumanizedMessage(jid, { text: statusReply });
                        if (s) {
                            const rObj = { id: s.key.id, text: statusReply, fromMe: true, time: getFormattedTime(), sender: getBotSenderId(), pushName: "Robô 🤖" };
                            await saveMessage(jid, rObj, "Robo");
                            io.emit('new_msg', { jid, ...rObj });
                        }
                        return; // Interrompe para não mostrar o menu logo abaixo
                    }
                }
            } catch (e) {
                console.error(`❌ Erro na busca inteligente por ID #${detectedPedidoId}:`, e.message);
            }
        }

        const estado = chatData.estado || 'normal';
        let reply = "";

        // Se for uma resposta de pesquisa, já lidamos com o menu acima e demos 'return'
        if (isSurveyResponse) return;

        // --- LÓGICA DE RESPOSTAS (ESTADO: AGUARDANDO ID DO PEDIDO) ---
        if (estado === 'aguardando_id_pedido') {
            const possibleId = (text.match(/\d+/) || [])[0];
            if (possibleId) {
                try {
                    const resp = await fetch(`${DELIVERY_API_URL}/${possibleId}`);
                    if (resp.ok) {
                        const ped = await resp.json();
                        const stMap = { 
                            'recebido': 'Preparando 👨‍🍳', 
                            'preparando': 'Preparando 👨‍🍳', 
                            'pronto': 'Pronto 🥡', 
                            'saiu_entrega': 'A caminho 🛵', 
                            'servido': 'Saiu para Entrega 🛵', 
                            'entregue': 'Entregue 😋', 
                            'aguardando_fechamento': 'Entregue 😋' 
                        };
                        const statusDesc = stMap[ped.status] || ped.status || 'Em processamento... ⏳';
                        reply = await getPedidoResumo(possibleId, statusDesc, pushName);
                        
                        if (reply) {
                            chats[jid].activePedidoId = possibleId;
                            chats[jid].estado = 'delivery';
                        } else {
                            throw new Error('Falha no resumo');
                        }
                    } else {
                        reply = `Ops! Não conseguimos localizar o pedido #${possibleId}. Por favor, verifique se o número está correto ou digite '5' para falar com um atendente.`;
                        chats[jid].estado = 'normal';
                    }
                } catch (e) {
                    console.error(`❌ Erro ao consultar pedido #${possibleId}:`, e.message);
                    reply = "Erro ao consultar o status do pedido. Tente novamente mais tarde. 😕";
                    chats[jid].estado = 'normal';
                }
            } else {
                reply = "Por favor, envie apenas o NÚMERO do seu pedido. Exemplo: 1234";
            }
            await db.set('chats', chats).write();
            
            const s = await sendHumanizedMessage(jid, { text: reply });
            if (s) {
                const rObj = { id: s.key.id, text: reply, fromMe: true, time: getFormattedTime(), sender: getBotSenderId(), pushName: "Robô 🤖" };
                await saveMessage(jid, rObj, "Robo");
                io.emit('new_msg', { jid, ...rObj });
            }
            return;
        }

        // --- LÓGICA DE RESPOSTAS (ESTADO: DELIVERY) ---
        if (estado === 'delivery') {
            const isCheckStatus = text === '1' || normalizedText.includes('status') || normalizedText.includes('rastrear') || (normalizedText.includes('pedido') && !normalizedText.includes('fazer'));
            const isCallHuman = text === '2' || normalizedText.includes('atendente') || normalizedText.includes('falar') || normalizedText.includes('ajuda') || normalizedText.includes('humano');
            const isExit = text === '3' || normalizedText.includes('voltar') || normalizedText.includes('sair') || normalizedText.includes('encerrar');

            if (isCheckStatus) {
                const pId = chatData.activePedidoId;
                try {
                    const resp = await fetch(`${DELIVERY_API_URL}/${pId}`);
                    const ped = await resp.json();
                    const stMap = { 
                        'recebido': 'Preparando 👨‍🍳', 
                        'preparando': 'Preparando 👨‍🍳', 
                        'pronto': 'Pronto 🥡', 
                        'saiu_entrega': 'A caminho 🛵', 
                        'servido': 'Saiu para Entrega 🛵', 
                        'entregue': 'Entregue 😋', 
                        'aguardando_fechamento': 'Entregue 😋' 
                    };
                    const btexts = await getBotTexts();
                    reply = btexts.delivery_opt1.replace('{pId}', pId).split('{nome}').join(pushName || '').replace('{status}', stMap[ped.status] || ped.status);
                } catch (e) { 
                    console.error(`❌ Erro ao consultar status do pedido #${pId}:`, e.message);
                    reply = "Erro ao consultar status. 😕"; 
                }
            } else if (isCallHuman) {
                const btexts = await getBotTexts();
                reply = btexts.delivery_opt2;
                chats[jid].atendimentoManual = true;
                await db.set('chats', chats).write();
                io.emit('status_atendimento', { jid, atendimentoManual: true });
            } else if (isExit) {
                chats[jid].estado = 'normal';
                chats[jid].activePedidoId = null;
                await db.set('chats', chats).write();
                const btexts = await getBotTexts();
                reply = "Prontinho! Você saiu do acompanhamento do pedido. 🔄\n\n" + btexts.welcome.split('{nome}').join(pushName || '');
            } else {
                // Checar menus dinâmicos de delivery
                const btexts = await getBotTexts();
                if (btexts.customMenusDelivery && btexts.customMenusDelivery.length > 0) {
                    const match = btexts.customMenusDelivery.find(m => text === m.option);
                    if (match) {
                        reply = match.response;
                    }
                }
            }
        } 
        
        // --- LÓGICA DE RESPOSTAS (ESTADO: NORMAL OU SE NÃO ENTROU NO DELIVERY ACIMA) ---
        if (!reply) {
            const btexts = await getBotTexts();
            const isMenu1 = text === '1' || normalizedText.includes('cardapio') || normalizedText.includes('menu') || normalizedText.includes('lista');
            const isMenu2 = text === '2' || normalizedText.includes('fazer pedido') || normalizedText.includes('pedir') || normalizedText.includes('comprar');
            const isMenu3 = text === '3' || normalizedText.includes('promo') || normalizedText.includes('oferta');
            const isMenu4 = text === '4' || normalizedText.includes('endereco') || normalizedText.includes('local') || normalizedText.includes('onde') || normalizedText.includes('horario');
            const isMenu5 = text === '5' || normalizedText.includes('atendente') || normalizedText.includes('falar') || normalizedText.includes('ajuda') || normalizedText.includes('humano');
            const isMenu6 = text === '6' || normalizedText.includes('acompanhar pedido') || normalizedText.includes('acompanhar delivery');

            if (isMenu1) {
                reply = btexts.menu1;
            } else if (isMenu2) {
                reply = btexts.menu2;
            } else if (isMenu3) {
                try {
                    const response = await fetch('https://garconnexpress.vercel.app/api/menu');
                    const menu = await response.json();
                    const promos = menu.filter(item => item.em_promocao && item.visivel);
                    if (promos.length > 0) {
                        reply = "🔥 *PROMOÇÕES IMPERDÍVEIS DE HOJE*\n\n" + promos.map(p => `✨ *${p.nome}*\n💰 Por apenas: *R$ ${parseFloat(p.preco).toFixed(2)}*\n`).join('\n') + "\n_Aproveite antes que acabe!_ 🏃💨";
                    } else {
                        reply = btexts.menu3;
                    }
                } catch (e) { reply = "Ops! Tive um problema ao buscar as promoções. Mas você pode ver tudo no nosso cardápio: https://garconnexpress.vercel.app/delivery"; }
            } else if (isMenu4) {
                reply = btexts.menu4;
            } else if (isMenu5) {
                reply = btexts.menu5;
                chats[jid].atendimentoManual = true;
                await db.set('chats', chats).write();
                io.emit('status_atendimento', { jid, atendimentoManual: true });
            } else if (isMenu6) {
                const cleanPhone = jid.split('@')[0].replace(/\D/g, '');
                try {
                    const baseUrl = DELIVERY_API_URL.replace('/pedidos', '');
                    const response = await fetch(`${baseUrl}/pedidos/ativo-telefone/${cleanPhone}`);
                    if (response.ok) {
                        const pedido = await response.json();
                        if (pedido && pedido.id) {
                            chats[jid].estado = 'delivery';
                            chats[jid].activePedidoId = String(pedido.id);
                            await db.set('chats', chats).write();

                            const stMap = { 
                                'recebido': 'Recebido 📝', 
                                'preparando': 'Preparando 👨‍🍳🔥', 
                                'pronto': 'Pronto 🥡✨', 
                                'saiu_entrega': 'Saiu para Entrega 🛵💨',
                                'entregue': 'Entregue 😋🥤',
                                'cancelado': 'Cancelado ❌'
                            };
                            const statusText = stMap[pedido.status] || pedido.status;
                            const statusReply = await getPedidoResumo(pedido.id, statusText, pushName);
                            
                            if (statusReply) {
                                chats[jid].estado = 'delivery';
                                chats[jid].activePedidoId = String(pedido.id);
                                await db.set('chats', chats).write();
                                reply = statusReply;
                            } else {
                                throw new Error('Falha no resumo');
                            }
                        } else {
                            throw new Error('Sem pedido');
                        }
                    } else {
                        throw new Error('Resposta inválida');
                    }
                } catch (e) {
                    reply = "Entendido! 📦\n\nNão encontrei nenhum pedido ativo associado ao seu número de WhatsApp.\n\nPor favor, digite apenas o *número do seu Pedido Delivery* (ex: 1234) para consultarmos o status:";
                    chats[jid].estado = 'aguardando_id_pedido';
                    await db.set('chats', chats).write();
                }
            } else if (!/^[1-6]/.test(text)) {
                // Checar menus dinâmicos principais
                let match = null;
                if (btexts.customMenusMain && btexts.customMenusMain.length > 0) {
                    match = btexts.customMenusMain.find(m => text === m.option);
                }
                
                if (match) {
                    reply = match.response;
                } else {
                    // FALLBACK INTELIGENTE: Se não entendeu e está em delivery, mostra o menu de delivery
                    if (estado === 'delivery') {
                        reply = btexts.delivery.split('{nome}').join(pushName || '');
                        if (btexts.customMenusDelivery && btexts.customMenusDelivery.length > 0) {
                            btexts.customMenusDelivery.forEach(m => {
                                reply += `\n${m.option}️⃣ - ${m.title} 📌`;
                            });
                        }
                    } else {
                        // Se não está em delivery, mostra o menu normal de boas-vindas
                        reply = btexts.welcome.split('{nome}').join(pushName || '');
                        if (btexts.customMenusMain && btexts.customMenusMain.length > 0) {
                            // Procura variações de "Basta digitar", "Digite", "Escolha" para inserir o menu extra antes dessa frase final
                            const regexFim = /(_|\*)*(basta digitar|digite o n|escolha uma|para escolher|digite a op)/i;
                            const matchFim = reply.match(regexFim);
                            
                            let customMenuText = '';
                            btexts.customMenusMain.forEach(m => {
                                customMenuText += `${m.option}️⃣ - ${m.title} 📌\n`;
                            });
                            
                            if (matchFim && matchFim.index > 0) {
                                const antes = reply.substring(0, matchFim.index);
                                const depois = reply.substring(matchFim.index);
                                reply = antes + customMenuText + '\n' + depois;
                            } else {
                                reply += `\n\n${customMenuText}`;
                            }
                        }
                    }
                }
            }
        }

        if (reply) {
            const s = await sendHumanizedMessage(jid, { text: reply });
            if (s) {
                const rObj = { id: s.key.id, text: reply, fromMe: true, time: getFormattedTime(), sender: getBotSenderId(), pushName: "Robô 🤖" };
                await saveMessage(jid, rObj, "Robo");
                io.emit('new_msg', { jid, ...rObj });
            }
        }
            } catch (err) {
                console.error('❌ [messages.upsert] Erro ao processar mensagem:', err);
            }
        });
    } catch (err) {
        console.error('❌ [WhatsApp] Falha ao iniciar conexão:', err.message);
        lastConnectError = err.message;
        connectStep = 'connect_error';
        io.emit('status', buildStatusPayload());
        reconnectAttempt += 1;
        const delayMs = calculateReconnectDelay(reconnectAttempt);
        console.log(`🔄 [WhatsApp] Tentando novamente em ${Math.round(delayMs / 1000)}s (tentativa ${reconnectAttempt})...`);
        scheduleReconnect(delayMs);
    } finally {
        isConnectingWhatsApp = false;
        if (pendingManualQrRequest) {
            pendingManualQrRequest = false;
            requestWhatsAppQrOrReconnect('queued_manual', true);
        }
    }
}

process.on('unhandledRejection', (reason) => {
    console.error('❌ [UnhandledRejection]:', reason);
});

if (require.main === module) {
    initDB().then(async () => {
        await mergeDuplicateChats();
        server.listen(port, () => connectToWhatsApp());
        setInterval(checkInactivity, 60000); // Checa inatividade a cada 1 minuto
        setInterval(cleanupOldChats, 3600000); // Limpa chats antigos a cada 1 hora
        cleanupOldChats(); // Limpeza inicial ao ligar o robô
    }).catch((err) => {
        console.error('❌ [Startup] Erro fatal ao inicializar DB:', err);
        process.exit(1);
    });
}

module.exports = {
    app,
    server,
    io,
    initDB,
    usePostgresAuthState,
    isFatalPostgresConfigError,
    connectToWhatsApp,
    requestWhatsAppQrOrReconnect,
    decideReconnectAction,
    resolveWhatsAppVersion,
    calculateReconnectDelay,
    persistMediaBuffer,
    persistBase64Image,
    pruneMapEntries,
    cleanupOldMediaFiles,
    runInBatches,
    _setTestDb: (newDb) => { db = newDb; },
    _setBaileysLoaderForTest: (loader) => {
        customBaileysLoader = loader || null;
        baileysModulePromise = null;
    },
    _getTestState: () => ({
        statusConexao,
        lastQr,
        connectStep,
        lastDisconnectCode,
        lastConnectError,
        pgAuthDisabledReason,
        qrTimeoutCycles,
        reconnectAttempt
    }),
    _resetTestState: () => {
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        statusConexao = 'DESCONECTADO';
        lastQr = null;
        connectStep = 'idle';
        lastDisconnectCode = null;
        lastConnectError = null;
        pgAuthDisabledReason = null;
        qrTimeoutCycles = 0;
        reconnectAttempt = 0;
        activePairHasCreds = false;
        isConnectingWhatsApp = false;
        pendingManualQrRequest = false;
        zapSessionSchemaReady = false;
        zapDbSchemaReady = false;
        sock = null;
    }
};
