const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const session = require('express-session');
const fs = require('fs');
const crypto = require('crypto');

if (!fs.existsSync('./uploads')) fs.mkdirSync('./uploads');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(express.static(__dirname));

const sessionMiddleware = session({
    secret: 's3Cur3_s3cr3t_k3Y', resave: false, saveUninitialized: false, 
    cookie: { maxAge: 1000 * 60 * 60 * 24 * 7, httpOnly: true }
});
app.use(sessionMiddleware);
io.use((socket, next) => sessionMiddleware(socket.request, {}, next));

const ALGORITHM = 'aes-256-ctr';
const ENCRYPTION_KEY = crypto.scryptSync('Kasatka_Super_Secret_Media_Key_2026', 'salt', 32);

function encryptBuffer(buffer) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(ALGORITHM, ENCRYPTION_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()]);
    return Buffer.concat([iv, encrypted]);
}

function decryptBuffer(buffer) {
    const iv = buffer.slice(0, 16);
    const encrypted = buffer.slice(16);
    const decipher = crypto.createDecipheriv(ALGORITHM, ENCRYPTION_KEY, iv);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

const onlineUsers = new Set();
const avatarColors = ['#f44336', '#e91e63', '#9c27b0', '#673ab7', '#3f51b5', '#2196f3', '#03a9f4', '#00bcd4', '#009688', '#4caf50', '#8bc34a', '#ff9800', '#ff5722', '#795548'];

const db = new sqlite3.Database('./messenger.db', (err) => {
    db.serialize(() => {
        db.run(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT UNIQUE, password TEXT, public_username TEXT UNIQUE, display_name TEXT, bio TEXT DEFAULT '', avatar_url TEXT DEFAULT '', color TEXT, theme_accent TEXT DEFAULT '#0b57d0', invisible_mode INTEGER DEFAULT 0, last_seen DATETIME DEFAULT CURRENT_TIMESTAMP)`);
        db.run(`CREATE TABLE IF NOT EXISTS friendships (user_id1 INTEGER, user_id2 INTEGER, local_name TEXT DEFAULT NULL, PRIMARY KEY (user_id1, user_id2))`);
        db.run(`CREATE TABLE IF NOT EXISTS friend_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, sender_id INTEGER, receiver_id INTEGER, status TEXT DEFAULT 'pending')`);
        
        // Таблицы сообщений
        db.run(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, sender_id INTEGER, receiver_id INTEGER, content TEXT, media_url TEXT DEFAULT '', media_type TEXT DEFAULT '', timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, is_read INTEGER DEFAULT 0, is_edited INTEGER DEFAULT 0)`);
        db.run(`CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)`);
        db.run(`CREATE TABLE IF NOT EXISTS group_members (group_id INTEGER, user_id INTEGER)`);
        db.run(`CREATE TABLE IF NOT EXISTS group_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id INTEGER, sender_id INTEGER, content TEXT, media_url TEXT DEFAULT '', media_type TEXT DEFAULT '', timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, is_edited INTEGER DEFAULT 0)`);
        
        // Умное добавление колонок редактирования (если база старая)
        db.run(`ALTER TABLE messages ADD COLUMN is_edited INTEGER DEFAULT 0`, () => {});
        db.run(`ALTER TABLE group_messages ADD COLUMN is_edited INTEGER DEFAULT 0`, () => {});
    });
});

app.post('/api/upload', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    const { fileData, fileType } = req.body;
    const matches = fileData.match(/^data:(.+);base64,(.+)$/);
    if (!matches) return res.status(400).send();
    
    const ext = fileType.includes('video') ? 'mp4' : 'jpg'; 
    const filename = `media_${Date.now()}_${Math.floor(Math.random()*1000)}.${ext}`;
    
    const fileBuffer = Buffer.from(matches[2], 'base64');
    const encryptedBuffer = encryptBuffer(fileBuffer);
    
    fs.writeFile(`./uploads/${filename}.kasatka`, encryptedBuffer, (err) => {
        if(err) return res.status(500).send();
        res.json({ url: `/api/media/${filename}`, type: fileType.includes('video') ? 'video' : 'image' });
    });
});

app.get('/api/media/:filename', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    const filepath = `./uploads/${req.params.filename}.kasatka`;
    if (!fs.existsSync(filepath)) return res.status(404).send();

    try {
        const encryptedBuffer = fs.readFileSync(filepath);
        const decryptedBuffer = decryptBuffer(encryptedBuffer);
        res.setHeader('Content-Type', req.params.filename.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg');
        res.send(decryptedBuffer);
    } catch (e) { res.status(500).send(); }
});

// Авторизация и профиль
app.post('/api/register', (req, res) => {
    const { login, password, confirm_password, public_username, display_name, color } = req.body; 
    if (password !== confirm_password) return res.status(400).json({ message: "Пароли не совпадают!" });
    db.run('INSERT INTO users (login, password, public_username, display_name, color) VALUES (?, ?, ?, ?, ?)', [login, bcrypt.hashSync(password, 8), public_username.toLowerCase(), display_name, color || avatarColors[0]], function(err) {
        if (err) return res.status(500).json({ message: "Логин или Username заняты!" }); res.json({ message: 'Успешно!' });
    });
});
app.post('/api/login', (req, res) => {
    db.get('SELECT * FROM users WHERE login = ?', [req.body.login], (err, user) => {
        if (!user || !bcrypt.compareSync(req.body.password, user.password)) return res.status(401).json({ message: "Ошибка входа" });
        req.session.userId = user.id; db.run('UPDATE users SET last_seen = CURRENT_TIMESTAMP WHERE id = ?', [user.id]); res.json({ message: "Успех" });
    });
});
app.post('/api/logout', (req, res) => { 
    if(req.session.userId) db.run('UPDATE users SET last_seen = CURRENT_TIMESTAMP WHERE id = ?', [req.session.userId]);
    req.session.destroy(); res.json({ message: 'Вышли' }); 
});
app.get('/api/me', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.get('SELECT id, public_username, display_name, bio, avatar_url, color, theme_accent, invisible_mode FROM users WHERE id = ?', [req.session.userId], (err, user) => res.json(user));
});
app.post('/api/profile/edit', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.run('UPDATE users SET display_name = ?, bio = ?, avatar_url = ? WHERE id = ?', [req.body.display_name, req.body.bio, req.body.avatar_url, req.session.userId], () => res.json({ success: true }));
});
app.post('/api/settings/theme', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.run('UPDATE users SET theme_accent = ? WHERE id = ?', [req.body.theme_accent, req.session.userId], () => res.json({ success: true }));
});
app.post('/api/settings/invisible', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.run('UPDATE users SET invisible_mode = ? WHERE id = ?', [req.body.invisible_mode, req.session.userId], () => res.json({ success: true }));
});

// РОУТ ДЛЯ БЕЙДЖЕЙ (НОВОЕ)
app.get('/api/badges', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    const myId = req.session.userId;
    db.get(`SELECT COUNT(*) as unread FROM messages WHERE receiver_id = ? AND is_read = 0`, [myId], (err, rowMsg) => {
        db.get(`SELECT COUNT(*) as requests FROM friend_requests WHERE receiver_id = ? AND status = 'pending'`, [myId], (err, rowReq) => {
            res.json({ unread_chats: rowMsg ? rowMsg.unread : 0, pending_requests: rowReq ? rowReq.requests : 0 });
        });
    });
});

app.post('/api/friends/request', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    const myId = req.session.userId;
    db.get('SELECT id FROM users WHERE public_username = ?', [req.body.username.replace('@', '').toLowerCase()], (err, target) => {
        if (!target) return res.status(404).json({ message: 'Пользователь не найден' });
        if (target.id === myId) return res.status(400).json({ message: 'Это вы' });
        db.get('SELECT * FROM friendships WHERE user_id1 = ? AND user_id2 = ?', [myId, target.id], (err, f) => {
            if(f) return res.status(400).json({ message: 'Уже в контактах' });
            db.run('INSERT INTO friend_requests (sender_id, receiver_id) VALUES (?, ?)', [myId, target.id], () => res.json({ message: 'Заявка отправлена!' }));
        });
    });
});
app.get('/api/friends/requests', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.all(`SELECT r.id as request_id, u.id, u.display_name, u.avatar_url, u.color FROM friend_requests r JOIN users u ON r.sender_id = u.id WHERE r.receiver_id = ? AND r.status = 'pending'`, [req.session.userId], (err, reqs) => res.json(reqs || []));
});
app.post('/api/friends/respond', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    const { request_id, action } = req.body; 
    db.get('SELECT sender_id FROM friend_requests WHERE id = ? AND receiver_id = ?', [request_id, req.session.userId], (err, reqData) => {
        if(!reqData) return res.status(400).send();
        db.run('DELETE FROM friend_requests WHERE id = ?', [request_id]);
        if(action === 'accept') {
            db.run('INSERT INTO friendships (user_id1, user_id2) VALUES (?, ?), (?, ?)', [req.session.userId, reqData.sender_id, reqData.sender_id, req.session.userId], () => res.json({ success: true }));
        } else { res.json({ success: true }); }
    });
});
app.post('/api/friends/rename', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.run('UPDATE friendships SET local_name = ? WHERE user_id1 = ? AND user_id2 = ?', [req.body.new_name || null, req.session.userId, req.body.friend_id], () => res.json({ success: true }));
});
app.post('/api/friends/remove', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.run('DELETE FROM friendships WHERE (user_id1 = ? AND user_id2 = ?) OR (user_id1 = ? AND user_id2 = ?)', [req.session.userId, req.body.friend_id, req.body.friend_id, req.session.userId], () => res.json({ success: true }));
});
app.get('/api/contacts', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    const sql = `SELECT u.id, COALESCE(f.local_name, u.display_name) as display_name, u.public_username, u.avatar_url, u.color, u.last_seen, u.invisible_mode FROM users u JOIN friendships f ON u.id = f.user_id2 WHERE f.user_id1 = ?`;
    db.all(sql, [req.session.userId], (err, contacts) => res.json(contacts || []));
});

app.get('/api/chats/active', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    const myId = req.session.userId;
    db.all(`
        SELECT u.id, COALESCE(f.local_name, u.display_name) as display_name, u.avatar_url, u.color, u.last_seen, u.invisible_mode, 'direct' as type,
        (SELECT COUNT(*) FROM messages WHERE sender_id = u.id AND receiver_id = ? AND is_read = 0) as unread_count
        FROM users u JOIN friendships f ON u.id = f.user_id2 
        WHERE f.user_id1 = ? AND EXISTS (SELECT 1 FROM messages m WHERE (m.sender_id = ? AND m.receiver_id = u.id) OR (m.sender_id = u.id AND m.receiver_id = ?))
    `, [myId, myId, myId, myId], (err, directChats) => {
        db.all(`SELECT g.id, g.name as display_name, 'group' as type FROM groups g JOIN group_members gm ON g.id = gm.group_id WHERE gm.user_id = ?`, [myId], (err, groups) => {
            res.json([...(directChats||[]), ...(groups||[])]);
        });
    });
});
app.get('/api/users/:id/profile', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.get('SELECT u.id, u.public_username, u.display_name, u.bio, u.avatar_url, u.color, u.last_seen, u.invisible_mode, f.local_name FROM users u LEFT JOIN friendships f ON u.id = f.user_id2 AND f.user_id1 = ? WHERE u.id = ?', [req.session.userId, req.params.id], (err, user) => {
        if (!user) return res.status(404).send();
        user.real_name = user.display_name;
        if(user.local_name) user.display_name = user.local_name;
        db.get('SELECT 1 FROM friendships WHERE user_id1 = ? AND user_id2 = ?', [req.session.userId, req.params.id], (e, row) => {
            user.is_friend = !!row;
            db.all(`SELECT g.id, g.name FROM groups g JOIN group_members gm1 ON g.id = gm1.group_id JOIN group_members gm2 ON g.id = gm2.group_id WHERE gm1.user_id = ? AND gm2.user_id = ?`, [req.session.userId, req.params.id], (err, sharedGroups) => res.json({ user, sharedGroups: sharedGroups || [] }));
        });
    });
});
app.get('/api/messages/:friendId', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.run('UPDATE messages SET is_read = 1 WHERE sender_id = ? AND receiver_id = ?', [req.params.friendId, req.session.userId], () => {
        db.all(`
            SELECT m.*, u.color, u.avatar_url, COALESCE(f.local_name, u.display_name) as sender_name 
            FROM messages m JOIN users u ON m.sender_id = u.id LEFT JOIN friendships f ON u.id = f.user_id2 AND f.user_id1 = ?
            WHERE (m.sender_id = ? AND m.receiver_id = ?) OR (m.sender_id = ? AND m.receiver_id = ?) ORDER BY m.timestamp ASC
        `, [req.session.userId, req.session.userId, req.params.friendId, req.params.friendId, req.session.userId], (err, messages) => res.json(messages || []));
    });
});

app.post('/api/groups/create', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.run('INSERT INTO groups (name) VALUES (?)', [req.body.name], function() {
        const groupId = this.lastID;
        const allMembers = [...req.body.memberIds, req.session.userId];
        const placeholders = allMembers.map(() => '(?, ?)').join(',');
        const values = []; allMembers.forEach(id => { values.push(groupId, id); });
        db.run(`INSERT INTO group_members (group_id, user_id) VALUES ${placeholders}`, values, () => res.json({ message: 'Создано!', groupId }));
    });
});
app.get('/api/groups/:groupId/messages', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.all(`
        SELECT gm.*, COALESCE(f.local_name, u.display_name) as sender_name, u.avatar_url, u.color 
        FROM group_messages gm JOIN users u ON gm.sender_id = u.id LEFT JOIN friendships f ON u.id = f.user_id2 AND f.user_id1 = ?
        WHERE gm.group_id = ? ORDER BY gm.timestamp ASC
    `, [req.session.userId, req.params.groupId], (err, messages) => res.json(messages || []));
});
app.get('/api/groups/:groupId/profile', (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    db.get('SELECT * FROM groups WHERE id = ?', [req.params.groupId], (err, group) => {
        db.all(`SELECT u.id, COALESCE(f.local_name, u.display_name) as display_name, u.avatar_url, u.color, u.last_seen, u.invisible_mode FROM users u JOIN group_members gm ON u.id = gm.user_id LEFT JOIN friendships f ON u.id = f.user_id2 AND f.user_id1 = ? WHERE gm.group_id = ?`, [req.session.userId, req.params.groupId], (err, members) => res.json({ group, members: members || [] }));
    });
});

// --- SOCKET.IO ---
io.on('connection', (socket) => {
    const session = socket.request.session;
    if (!session || !session.userId) return socket.disconnect();
    const userId = session.userId;
    
    socket.join(userId.toString());
    db.all('SELECT group_id FROM group_members WHERE user_id = ?', [userId], (err, rows) => {
        if (rows) rows.forEach(row => socket.join(`group_${row.group_id}`));
    });

    db.run('UPDATE users SET last_seen = CURRENT_TIMESTAMP WHERE id = ?', [userId]);

    db.get('SELECT invisible_mode FROM users WHERE id = ?', [userId], (err, user) => {
        if (user && user.invisible_mode === 0) {
            onlineUsers.add(userId.toString());
            io.emit('user status', { userId: userId.toString(), status: 'online' });
        }
        socket.emit('online users', Array.from(onlineUsers));
    });

    socket.on('private message', ({ content, media_url, media_type, to }) => {
        db.run('INSERT INTO messages (sender_id, receiver_id, content, media_url, media_type, is_read) VALUES (?, ?, ?, ?, ?, 0)', [userId, to, content || '', media_url || '', media_type || ''], function() {
            const msgId = this.lastID;
            db.get('SELECT display_name, color, avatar_url FROM users WHERE id = ?', [userId], (err, user) => {
                const message = { id: msgId, content, media_url, media_type, from: userId, sender_name: user.display_name, color: user.color, avatar_url: user.avatar_url, to, timestamp: new Date(), is_edited: 0 };
                io.to(to.toString()).emit('private message', message);
                io.to(userId.toString()).emit('private message', message);
            });
        });
    });

    socket.on('group message', ({ content, media_url, media_type, groupId }) => {
        db.run('INSERT INTO group_messages (group_id, sender_id, content, media_url, media_type) VALUES (?, ?, ?, ?, ?)', [groupId, userId, content || '', media_url || '', media_type || ''], function() {
            const msgId = this.lastID;
            db.get('SELECT display_name, color, avatar_url FROM users WHERE id = ?', [userId], (err, user) => {
                const message = { id: msgId, content, media_url, media_type, groupId, from: userId, sender_name: user.display_name, color: user.color, avatar_url: user.avatar_url, timestamp: new Date(), is_edited: 0 };
                io.to(`group_${groupId}`).emit('group message', message);
            });
        });
    });

    // УДАЛЕНИЕ И ИЗМЕНЕНИЕ СООБЩЕНИЙ
    socket.on('edit message', ({ msgId, newContent, isGroup, to }) => {
        const table = isGroup ? 'group_messages' : 'messages';
        db.run(`UPDATE ${table} SET content = ?, is_edited = 1 WHERE id = ? AND sender_id = ?`, [newContent, msgId, userId], function() {
            if (this.changes > 0) {
                const targetRoom = isGroup ? `group_${to}` : to.toString();
                io.to(targetRoom).emit('message edited', { msgId, newContent, isGroup });
                if (!isGroup) io.to(userId.toString()).emit('message edited', { msgId, newContent, isGroup });
            }
        });
    });

    socket.on('delete message', ({ msgId, isGroup, to }) => {
        const table = isGroup ? 'group_messages' : 'messages';
        db.run(`DELETE FROM ${table} WHERE id = ? AND sender_id = ?`, [msgId, userId], function() {
            if (this.changes > 0) {
                const targetRoom = isGroup ? `group_${to}` : to.toString();
                io.to(targetRoom).emit('message deleted', { msgId, isGroup });
                if (!isGroup) io.to(userId.toString()).emit('message deleted', { msgId, isGroup });
            }
        });
    });

    socket.on('typing', ({ to, chatType, isTyping }) => {
        db.get('SELECT display_name FROM users WHERE id = ?', [userId], (err, user) => {
            const room = chatType === 'direct' ? to.toString() : `group_${to}`;
            io.to(room).emit('typing', { from: userId, username: user.display_name, isTyping, chatId: to, chatType });
        });
    });
    socket.on('mark read', ({ friendId }) => db.run('UPDATE messages SET is_read = 1 WHERE sender_id = ? AND receiver_id = ?', [friendId, userId]));

    socket.on('disconnect', () => {
        db.run('UPDATE users SET last_seen = CURRENT_TIMESTAMP WHERE id = ?', [userId], () => {
            db.get('SELECT invisible_mode FROM users WHERE id = ?', [userId], (err, user) => {
                if (user && user.invisible_mode === 0) {
                    onlineUsers.delete(userId.toString());
                    io.emit('user status', { userId: userId.toString(), status: 'offline', last_seen: new Date().toISOString() });
                }
            });
        });
    });
});

server.listen(3000, () => console.log('Сервер запущен! http://localhost:3000'));
