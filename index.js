const { default: makeWASocket, DisconnectReason, useMultiFileAuthState } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const P = require('pino');
const qrcode = require('qrcode-terminal');
const QRCode = require('qrcode');
const fs = require('fs');
const express = require('express');
const session = require('express-session');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const port = 3000;

// Express App Setup
const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Session Configuration
app.use(session({
    secret: 'whatsapp-bot-secret-key-123',
    resave: false,
    saveUninitialized: true,
    cookie: { secure: false }
}));

app.use(express.json());

// Auth Middleware
const isAuthenticated = (req, res, next) => {
    if (req.session.loggedIn) return next();
    res.redirect('/');
};

// Public routes
app.get('/', (req, res) => {
    if (req.session.loggedIn) {
        return res.redirect('/dashboard');
    }
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', (req, res) => {
    const { username, password } = req.body;
    if (username === 'admin' && password === 'admin123') {
        req.session.loggedIn = true;
        res.sendStatus(200);
    } else {
        res.sendStatus(401);
    }
});

app.get('/logout-dashboard', (req, res) => {
    req.session.destroy();
    res.redirect('/login.html');
});

app.get('/dashboard', isAuthenticated, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use('/style.css', express.static(path.join(__dirname, 'public', 'style.css')));
app.use(isAuthenticated, express.static('public'));

// Load responses
let responses = {};
try {
    responses = JSON.parse(fs.readFileSync('./responses.json', 'utf8'));
} catch (e) {
    console.error('❌ Error cargando responses.json');
}

// Bot State
let sock;
let currentQrUrl;
let isBotConnected = false;
let isConnecting = false;
let retryCount = 0; // Prevent infinite loops
const MAX_RETRIES = 3;
const AUTH_DIR = 'auth_info_whatsapp'; // New name to avoid locking/conflicts
const logger = P({ level: 'silent' });

// Helper to clean up EVERYTHING (Socket + Files + State)
async function cleanupEverything() {
    console.log('🧹 [CLEANUP] Iniciando limpieza total...');
    isBotConnected = false;
    isConnecting = false;
    currentQrUrl = null;

    // 1. Dismantle Socket
    if (sock) {
        try {
            console.log('   ↳ Desconectando socket y eliminando listeners...');
            sock.ev.removeAllListeners();
            sock.end();
        } catch (e) {
            console.log('   ⚠️ [CLEANUP] Aviso al cerrar socket:', e.message);
        }
        sock = null;
    }

    // 2. Clear Session Files with retry logic
    if (fs.existsSync(AUTH_DIR)) {
        try {
            console.log(`   ↳ Borrando carpeta de sesión: ${AUTH_DIR}`);
            // Small delay to let OS release file handles
            await new Promise(resolve => setTimeout(resolve, 800));
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });

            // Security check: if it still exists, wait more and try again
            if (fs.existsSync(AUTH_DIR)) {
                await new Promise(resolve => setTimeout(resolve, 1500));
                fs.rmSync(AUTH_DIR, { recursive: true, force: true });
            }
            console.log('   ✅ [CLEANUP] Carpeta eliminada satisfactoriamente.');
        } catch (e) {
            console.error(`   ❌ [CLEANUP] Error borrando carpeta:`, e.message);
        }
    }
}

async function connectToWhatsApp() {
    if (isConnecting) return;

    if (retryCount >= MAX_RETRIES) {
        console.log('🛑 [ERROR] Demasiados intentos fallidos. Deteniendo para evitar bucle.');
        io.emit('error', 'No se pudo generar el QR tras varios intentos. Recarga la página.');
        isConnecting = false;
        retryCount = 0;
        return;
    }

    isConnecting = true;
    io.emit('connecting', 'Preparando motor de WhatsApp...');

    try {
        console.log(`🤖 [BOT] Iniciando conexión (Intento ${retryCount + 1}/${MAX_RETRIES + 1})`);

        // Ensure we START CLEAN if this is a retry or re-init
        if (retryCount > 0 && fs.existsSync(AUTH_DIR)) {
            console.log('   ↳ Reintento detectado, asegurando limpieza previa...');
            await cleanupEverything();
            isConnecting = true; // cleanup sets it to false
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

        sock = makeWASocket({
            auth: state,
            printQRInTerminal: false,
            logger,
            browser: ['Bot Dashboard', 'Chrome', '1.0.0'],
            connectTimeoutMs: 40000,
            defaultQueryTimeoutMs: 0,
            // Keep alive settings to prevent premature drops
            keepAliveIntervalMs: 20000
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            console.log(`🔄 [STATE] Baileys: ${connection}`);

            if (qr) {
                console.log('📱 [QR] Generado y listo para escanear');
                retryCount = 0; // Reset count as we successfully got a QR
                QRCode.toDataURL(qr, (err, url) => {
                    if (err) return;
                    currentQrUrl = url;
                    io.emit('qr', url);
                });
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'close') {
                isConnecting = false;
                const statusCode = (lastDisconnect?.error instanceof Boom)
                    ? lastDisconnect.error.output.statusCode
                    : null;

                const isLoggedOut = (statusCode === DisconnectReason.loggedOut || statusCode === 401);

                console.log(`⚠️ [STATE] Conexión cerrada. Status: ${statusCode}. LoggedOut: ${isLoggedOut}`);

                if (isLoggedOut) {
                    retryCount++;
                    console.log('🚪 [RESTART] Sesión no válida. Limpiando y regenerando QR de inmediato...');
                    io.emit('connecting', 'Limpiando sesión expirada...');
                    await cleanupEverything();
                    // Reiniciamos con delay para asegurar que el FS está listo
                    setTimeout(() => connectToWhatsApp(), 2500);
                } else {
                    const shouldReconnect = statusCode !== 403 && statusCode !== 405;
                    if (shouldReconnect) {
                        console.log('🔄 [RESTART] Reconectando automáticamente...');
                        io.emit('connecting', 'Reconectando con WhatsApp...');
                        setTimeout(() => connectToWhatsApp(), 5000);
                    } else {
                        io.emit('disconnected', 'Conexión finalizada.');
                        isBotConnected = false;
                        currentQrUrl = null;
                        retryCount = 0;
                    }
                }
            } else if (connection === 'open') {
                console.log('🎉 [READY] BOT CONECTADO EXITOSAMENTE');
                retryCount = 0;
                isConnecting = false;
                isBotConnected = true;
                currentQrUrl = null;
                io.emit('ready');
            }
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            const msg = messages[0];
            if (!msg.message || msg.key.fromMe) return;

            const messageText = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
            const from = msg.key.remoteJid;
            const senderDisplay = from.split('@')[0];

            console.log(`[RECIBIDO] De: ${senderDisplay} | "${messageText}"`);
            io.emit('message_received', {
                from: senderDisplay,
                message: messageText,
                timestamp: new Date().toISOString()
            });

            const text = messageText.toLowerCase().trim();
            if (responses[text]) {
                try {
                    await sock.sendMessage(from, { text: responses[text] });
                    io.emit('message_sent', {
                        from: 'Bot',
                        message: responses[text],
                        timestamp: new Date().toISOString()
                    });
                } catch (err) { }
            }
        });

    } catch (err) {
        console.error('❌ Error fatal en connectToWhatsApp:', err);
        isConnecting = false;
        io.emit('error', 'Error al iniciar conexión');
    }
}

// Socket handler
io.on('connection', (socket) => {
    console.log(`🔌 Dashboard conectado: ${socket.id}`);

    if (isBotConnected) socket.emit('ready');
    else if (currentQrUrl) socket.emit('qr', currentQrUrl);

    socket.on('start_whatsapp', () => {
        console.log('🚀 Solicitud: Iniciar WhatsApp');
        retryCount = 0; // Reset count on manual start
        connectToWhatsApp();
    });

    socket.on('logout', async () => {
        console.log('🚪 Solicitud: Cerrar Sesión');
        retryCount = 0;
        await cleanupEverything();
        socket.emit('logout_success');
    });

    socket.on('update_responses', (fileContent) => {
        try {
            const lines = fileContent.split('\n');
            let count = 0;
            lines.forEach(line => {
                const parts = line.split('|');
                if (parts.length < 2) return;
                const keywords = parts[0].split(',').map(k => k.trim().toLowerCase());
                const response = parts.slice(1).join('|').trim();
                keywords.forEach(key => { if (key) { responses[key] = response; count++; } });
            });
            fs.writeFileSync('./responses.json', JSON.stringify(responses, null, 4));
            socket.emit('responses_updated', { success: true, message: 'Actualizado', count });
        } catch (err) {
            socket.emit('responses_updated', { success: false, message: 'Error' });
        }
    });
});

server.listen(port, () => {
    console.log(`🌐 Dashboard: http://localhost:${port}\n`);
    console.log('💡 El bot está listo. Estación de mando en el Dashboard.');
});

// Iniciamos manualmente desde el Dashboard
// connectToWhatsApp(); 
