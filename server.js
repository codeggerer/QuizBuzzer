const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    pingInterval: 10000,
    pingTimeout: 15000
});

const PORT = process.env.PORT || 3000;
const ROOM_CLEANUP_GRACE_MS = 15 * 60 * 1000; // Keep empty rooms alive for 15 min for reconnects
const groups = {};

function generateClientId() {
    return crypto.randomBytes(12).toString('hex');
}

function normalizePin(pin) {
    if (typeof pin !== 'string' && typeof pin !== 'number') return '';
    const cleaned = String(pin).replace(/\D/g, '').trim();
    return /^\d{6}$/.test(cleaned) ? cleaned : '';
}

function generateUniquePin() {
    for (let i = 0; i < 100; i++) {
        const pin = String(Math.floor(100000 + Math.random() * 900000));
        if (!groups[pin]) return pin;
    }
    return String(Math.floor(100000 + Math.random() * 900000));
}

function createGroupState() {
    return {
        mode: 'buzzer',
        locked: false,
        bannedUsers: [],
        lastWinner: null,
        lastWinnerColor: null,
        masterSocketId: null,
        masterClientId: null,
        masterConnected: false,
        controllerSocketId: null,
        controllerClientId: null,
        controllerConnected: false,
        players: [],
        timeLimit: 0,
        textTimeLimit: 10,
        textPhase: 'idle',
        timerTimeout: null,
        timerEndsAt: null,
        cleanupTimeout: null,
        scoreMode: 'standard',
        pointsPerWin: 1,
        minusPointsActive: false,
        minusPointsValue: 1,
        allowNegativeScore: false,
        drawTimeLimit: 60,
        drawVoteRanks: 2,
        drawPhase: 'idle',
        drawPrompt: '',
        drawings: [],
        drawVotes: {},
        drawResults: null,
        lieTimeLimit: 45,
        liePhase: 'idle',
        lieCorrectAnswer: '',
        lieAnswers: [],
        lieVotes: {},
        lieResults: null,
        quizTimeLimit: 15,
        quizSpeedPoints: 5,
        quizPhase: 'idle',
        quizQuestion: '',
        quizAnswers: {},
        quizCorrectChoice: null,
        survivalTimeLimit: 180,
        survivalType: 'timer',
        survivalStartLives: 3,
        survivalWinPoints: 5,
        survivalPhase: 'idle',
        survivalLives: {},
        survivalEliminated: [],
        survivalVotes: {},
        survivalResults: null,
        showGamePin: true
    };
}

function getConnectedPlayers(group) {
    return group.players.filter(p => p.connected !== false);
}

function getRemainingSeconds(group) {
    if (!group.timerEndsAt) return 0;
    return Math.max(0, Math.ceil((group.timerEndsAt - Date.now()) / 1000));
}

function scheduleRoomCleanupIfEmpty(gid) {
    const group = groups[gid];
    if (!group) return;
    const anyConnected = group.masterConnected || group.controllerConnected || getConnectedPlayers(group).length > 0;
    if (anyConnected) {
        if (group.cleanupTimeout) {
            clearTimeout(group.cleanupTimeout);
            group.cleanupTimeout = null;
        }
        return;
    }
    if (!group.cleanupTimeout) {
        group.cleanupTimeout = setTimeout(() => {
            const g = groups[gid];
            if (!g) return;
            const stillAny = g.masterConnected || g.controllerConnected || getConnectedPlayers(g).length > 0;
            if (!stillAny) {
                clearTimeout(g.timerTimeout);
                delete groups[gid];
            }
        }, ROOM_CLEANUP_GRACE_MS);
    }
}

function buildRoomRolesPayload(gid) {
    const group = groups[gid];
    return {
        groupId: gid,
        exists: !!group,
        hasMaster: !!(group && group.masterConnected),
        hasController: !!(group && group.controllerConnected),
        playerCount: group ? group.players.length : 0
    };
}

function broadcastRoomRoles(gid) {
    io.to(gid).emit('roomRolesStatus', buildRoomRolesPayload(gid));
}

function buildQuizResults(group, includePoints = false) {
    const speedPoints = parseInt(group.quizSpeedPoints) || 5;
    const results = { red: [], blue: [], yellow: [], green: [] };
    const sortedAnswers = Object.values(group.quizAnswers || {}).sort((a, b) => a.time - b.time);
    sortedAnswers.forEach((ans, index) => {
        if (results[ans.choice]) {
            results[ans.choice].push({
                playerId: ans.playerId,
                playerName: ans.playerName,
                playerColor: ans.playerColor,
                time: ans.time,
                order: index + 1,
                earnedPoints: 0
            });
        }
    });

    if (includePoints && group.quizCorrectChoice && group.scoreMode === 'standard') {
        const correctList = results[group.quizCorrectChoice] || [];
        correctList.forEach((item, index) => {
            item.earnedPoints = Math.max(1, speedPoints - index);
        });
    }
    return results;
}

function buildSyncState(group, gid, role, clientId) {
    const player = role === 'player' ? group.players.find(p => p.id === clientId) : null;
    const remainingSec = getRemainingSeconds(group);
    const activeSurvivalPlayers = group.players.filter(p => (group.survivalLives[p.id] || 0) > 0);

    return {
        groupId: gid,
        myPlayerId: clientId,
        mode: group.mode,
        locked: group.locked,
        lastWinner: group.lastWinner,
        lastWinnerColor: group.lastWinnerColor,
        bannedUsers: group.bannedUsers || [],
        buzzerRemainingSec: (group.mode === 'buzzer' && group.locked && group.timeLimit > 0) ? remainingSec : 0,

        // General & mode settings
        timeLimit: group.timeLimit,
        timeLimitActive: group.timeLimit > 0,
        textTimeLimit: group.textTimeLimit || 10,
        textPhase: group.textPhase || 'idle',
        textRemainingSec: (group.mode === 'text' && group.textPhase === 'running') ? remainingSec : 0,
        myCurrentText: player ? (player.currentText || '') : '',

        scoreMode: group.scoreMode,
        pointsPerWin: group.pointsPerWin,
        minusPointsActive: group.minusPointsActive,
        minusPointsValue: group.minusPointsValue,
        allowNegativeScore: group.allowNegativeScore,

        // Draw mode state
        drawPhase: group.drawPhase,
        drawPrompt: group.drawPrompt,
        drawTimeLimit: group.drawTimeLimit || 60,
        drawVoteRanks: group.drawVoteRanks || 2,
        drawRemainingSec: (group.mode === 'draw' && group.drawPhase === 'drawing') ? remainingSec : 0,
        drawSubmittedCount: group.drawings.length,
        drawTotalPlayers: getConnectedPlayers(group).length || group.players.length,
        drawHasSubmitted: player ? group.drawings.some(d => d.playerId === player.id) : false,
        drawHasVoted: player ? !!group.drawVotes[player.id] : false,
        drawings: (group.mode === 'draw' && group.drawPhase === 'voting')
            ? group.drawings.map(d => ({
                id: d.id,
                number: d.number,
                dataUrl: d.dataUrl,
                artistId: d.playerId
            }))
            : [],
        drawVoteCount: Object.keys(group.drawVotes || {}).length,
        drawResults: (group.mode === 'draw' && group.drawPhase === 'reveal') ? group.drawResults : null,

        // Lie mode state
        liePhase: group.liePhase || 'idle',
        lieTimeLimit: group.lieTimeLimit || 45,
        lieRemainingSec: (group.mode === 'lie' && group.liePhase === 'writing') ? remainingSec : 0,
        lieHasSubmitted: player ? ((player.currentLie || '').trim().length > 0) : false,
        lieMyText: player ? (player.currentLie || '') : '',
        lieSubmittedCount: group.players.filter(p => (p.currentLie || '').trim().length > 0).length,
        lieAnswers: (group.mode === 'lie' && group.liePhase === 'voting')
            ? group.lieAnswers.map(a => ({ id: a.id, text: a.text, authorId: a.playerId }))
            : [],
        lieHasVoted: player ? !!group.lieVotes[player.id] : false,
        lieVoteCount: Object.keys(group.lieVotes || {}).length,
        lieResults: (group.mode === 'lie' && group.liePhase === 'reveal') ? group.lieResults : null,
        lieCorrectAnswer: (group.mode === 'lie' && (group.liePhase === 'reveal' || role === 'controller')) ? group.lieCorrectAnswer : '',

        // Quiz mode state
        quizPhase: group.quizPhase || 'idle',
        quizQuestion: group.quizQuestion || '',
        quizTimeLimit: group.quizTimeLimit || 15,
        quizSpeedPoints: group.quizSpeedPoints || 5,
        quizRemainingSec: (group.mode === 'quiz' && group.quizPhase === 'running') ? remainingSec : 0,
        myQuizChoice: (player && group.quizAnswers[player.id]) ? group.quizAnswers[player.id].choice : null,
        quizSubmittedCount: Object.keys(group.quizAnswers || {}).length,
        quizResults: (group.mode === 'quiz' && (group.quizPhase === 'ended' || group.quizPhase === 'revealed'))
            ? buildQuizResults(group, group.quizPhase === 'revealed')
            : null,
        quizCorrectChoice: (group.mode === 'quiz' && group.quizPhase === 'revealed') ? group.quizCorrectChoice : null,

        // Survival mode state
        survivalPhase: group.survivalPhase || 'idle',
        survivalType: group.survivalType || 'timer',
        survivalTimeLimit: group.survivalTimeLimit || 180,
        survivalStartLives: group.survivalStartLives || 3,
        survivalWinPoints: group.survivalWinPoints || 5,
        survivalLives: group.survivalLives || {},
        survivalEliminated: group.survivalEliminated || [],
        survivalRemainingSec: (group.mode === 'survival' && group.survivalPhase === 'running' && group.survivalType === 'timer') ? remainingSec : 0,
        mySurvivalVoteId: (player && group.survivalVotes) ? (group.survivalVotes[player.id] || null) : null,
        survivalVotedCount: Object.keys(group.survivalVotes || {}).length,
        survivalTotalActive: activeSurvivalPlayers.length,
        survivalResults: (group.mode === 'survival' && (group.survivalPhase === 'reveal' || group.survivalPhase === 'finished'))
            ? group.survivalResults
            : null,

        hasController: !!group.controllerConnected,
        hasMaster: !!group.masterConnected,
        showGamePin: !!group.showGamePin,
        players: group.players
    };
}

app.get('/health', (req, res) => {
    res.status(200).json({ ok: true });
});

app.use(express.static(__dirname + '/public'));

io.on('connection', (socket) => {
    socket.on('joinGroup', ({ groupId, clientId, name, color, role, createNew, isAutoReconnect }) => {
        const validRole = ['player', 'master', 'controller'].includes(role) ? role : 'player';
        const safeName = (name && typeof name === 'string' && name.trim()) ? name.trim().toUpperCase() : 'ANONYM';
        const safeColor = color || '#0070f3';
        let requestedCid = (clientId && typeof clientId === 'string' && clientId.trim()) ? clientId.trim() : generateClientId();

        let gid = normalizePin(groupId);
        if (createNew && (validRole === 'master' || validRole === 'controller')) {
            gid = generateUniquePin();
            groups[gid] = createGroupState();
        } else {
            if (!gid || !groups[gid]) {
                socket.emit('joinError', {
                    message: 'Keine Lobby mit diesem 6-stelligen Game PIN gefunden!',
                    code: 'ROOM_NOT_FOUND',
                    isAutoReconnect: !!isAutoReconnect
                });
                return;
            }
        }

        const group = groups[gid];
        if (group.cleanupTimeout) {
            clearTimeout(group.cleanupTimeout);
            group.cleanupTimeout = null;
        }

        let assignedClientId = requestedCid;

        if (validRole === 'master') {
            if (group.masterConnected && group.masterSocketId !== socket.id && group.masterClientId !== requestedCid) {
                socket.emit('joinError', {
                    message: 'In dieser Lobby gibt es bereits einen aktiven Game Master!',
                    code: 'ROLE_TAKEN',
                    isAutoReconnect: !!isAutoReconnect
                });
                return;
            }
            group.masterSocketId = socket.id;
            group.masterClientId = requestedCid;
            group.masterConnected = true;
        } else if (validRole === 'controller') {
            if (group.controllerConnected && group.controllerSocketId !== socket.id && group.controllerClientId !== requestedCid) {
                socket.emit('joinError', {
                    message: 'In dieser Lobby gibt es bereits einen aktiven Controller!',
                    code: 'ROLE_TAKEN',
                    isAutoReconnect: !!isAutoReconnect
                });
                return;
            }
            group.controllerSocketId = socket.id;
            group.controllerClientId = requestedCid;
            group.controllerConnected = true;
        } else {
            let existingPlayer = group.players.find(p => p.id === requestedCid);
            if (!existingPlayer) {
                // Allow reconnecting player to reclaim their disconnected seat using same name + PIN
                existingPlayer = group.players.find(p => p.name === safeName && p.connected === false);
            }
            if (!existingPlayer) {
                const activeDuplicate = group.players.find(p => p.name === safeName && p.connected !== false);
                if (activeDuplicate) {
                    socket.emit('joinError', {
                        message: `Der Name "${safeName}" wird in dieser Lobby bereits aktiv verwendet!`,
                        code: 'NAME_TAKEN',
                        isAutoReconnect: !!isAutoReconnect
                    });
                    return;
                }
                const newPlayer = {
                    id: requestedCid,
                    socketId: socket.id,
                    name: safeName,
                    color: safeColor,
                    points: 0,
                    currentText: '',
                    currentLie: '',
                    connected: true
                };
                group.players.push(newPlayer);
                assignedClientId = newPlayer.id;
                if (group.mode === 'survival') {
                    initSurvivalState(group);
                }
            } else {
                existingPlayer.socketId = socket.id;
                existingPlayer.connected = true;
                existingPlayer.color = safeColor;
                existingPlayer.name = safeName;
                delete existingPlayer.disconnectedAt;
                assignedClientId = existingPlayer.id;
            }
        }

        if (socket.groupId && socket.groupId !== gid) {
            socket.leave(socket.groupId);
        }

        socket.join(gid);
        socket.groupId = gid;
        socket.clientId = assignedClientId;
        socket.userName = safeName;
        socket.userColor = safeColor;
        socket.userRole = validRole;

        socket.emit('syncState', buildSyncState(group, gid, validRole, assignedClientId));
        io.to(gid).emit('updatePlayerList', group.players);
        io.to(gid).emit('controllerPresenceChanged', { hasController: !!group.controllerConnected });
        broadcastRoomRoles(gid);
    });

    socket.on('checkRoomRoles', ({ groupId }) => {
        const gid = normalizePin(groupId);
        if (!gid) {
            socket.emit('roomRolesStatus', {
                groupId: '',
                exists: false,
                hasMaster: false,
                hasController: false,
                playerCount: 0
            });
            return;
        }
        socket.emit('roomRolesStatus', buildRoomRolesPayload(gid));
    });

    socket.on('leaveGroup', () => {
        const gid = socket.groupId;
        if (!gid || !groups[gid]) return;
        const group = groups[gid];
        let roleChanged = false;

        if (socket.userRole === 'master' && group.masterClientId === socket.clientId) {
            group.masterSocketId = null;
            group.masterClientId = null;
            group.masterConnected = false;
            roleChanged = true;
        } else if (socket.userRole === 'controller' && group.controllerClientId === socket.clientId) {
            group.controllerSocketId = null;
            group.controllerClientId = null;
            group.controllerConnected = false;
            roleChanged = true;
            io.to(gid).emit('controllerPresenceChanged', { hasController: false });
        } else if (socket.userRole === 'player') {
            const leavingPlayer = group.players.find(p => p.id === socket.clientId);
            if (leavingPlayer && leavingPlayer.socketId === socket.id) {
                group.players = group.players.filter(p => p.id !== socket.clientId);
                if (group.drawVotes) delete group.drawVotes[socket.clientId];
                if (group.quizAnswers) delete group.quizAnswers[socket.clientId];
                if (group.survivalVotes) delete group.survivalVotes[socket.clientId];
                io.to(gid).emit('updatePlayerList', group.players);
            }
        }

        socket.leave(gid);
        socket.groupId = null;
        socket.clientId = null;
        socket.userRole = null;

        if (roleChanged) {
            broadcastRoomRoles(gid);
        }
        scheduleRoomCleanupIfEmpty(gid);
    });

    function resetGroupRoundState(group, targetMode) {
        group.mode = targetMode;
        group.locked = false;
        group.lastWinner = null;
        group.lastWinnerColor = null;
        group.bannedUsers = [];
        group.players.forEach(p => { p.currentText = ''; p.currentLie = ''; });
        clearTimeout(group.timerTimeout);
        group.timerEndsAt = null;
        group.textPhase = 'idle';
        group.drawPhase = 'idle';
        group.drawPrompt = '';
        group.drawings = [];
        group.drawVotes = {};
        group.drawResults = null;
        group.liePhase = 'idle';
        group.lieAnswers = [];
        group.lieVotes = {};
        group.lieCorrectAnswer = '';
        group.lieResults = null;
        group.quizPhase = 'idle';
        group.quizAnswers = {};
        group.quizCorrectChoice = null;
        group.quizQuestion = '';
        group.survivalPhase = 'idle';
        group.survivalVotes = {};
        group.survivalResults = null;
        if (targetMode === 'survival') {
            initSurvivalState(group);
        }
    }

    socket.on('setMode', ({ mode }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && ['buzzer', 'text', 'draw', 'lie', 'quiz', 'survival'].includes(mode)) {
            resetGroupRoundState(group, mode);
            io.to(gid).emit('modeChanged', group.mode);
            io.to(gid).emit('updatePlayerList', group.players);
        }
    });

    socket.on('toggleGamePin', ({ show } = {}) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (!group) return;
        if (typeof show === 'boolean') {
            group.showGamePin = show;
        } else {
            group.showGamePin = !group.showGamePin;
        }
        io.to(gid).emit('gamePinStateChanged', {
            show: group.showGamePin,
            groupId: gid
        });
    });

    socket.on('toggleMode', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group) {
            const modes = ['buzzer', 'text', 'quiz', 'survival', 'draw', 'lie'];
            const nextIdx = (modes.indexOf(group.mode) + 1) % modes.length;
            resetGroupRoundState(group, modes[nextIdx]);
            io.to(gid).emit('modeChanged', group.mode);
            io.to(gid).emit('updatePlayerList', group.players);
        }
    });

    function finishDrawingPhase(gid) {
        const group = groups[gid];
        if (!group || group.mode !== 'draw' || group.drawPhase === 'voting') return;
        clearTimeout(group.timerTimeout);
        group.timerEndsAt = null;
        group.drawPhase = 'voting';

        const shuffled = [...group.drawings].sort(() => Math.random() - 0.5);
        shuffled.forEach((d, idx) => {
            d.number = idx + 1;
        });
        group.drawings = shuffled;

        io.to(gid).emit('startVotingPhase', {
            prompt: group.drawPrompt,
            voteRanks: group.drawVoteRanks || 2,
            drawings: group.drawings.map(d => ({
                id: d.id,
                number: d.number,
                dataUrl: d.dataUrl,
                artistId: d.playerId
            }))
        });
    }

    function requestAndFinishDrawingPhase(gid) {
        const group = groups[gid];
        if (!group || group.mode !== 'draw' || group.drawPhase !== 'drawing') return;
        clearTimeout(group.timerTimeout);
        group.timerEndsAt = null;
        io.to(gid).emit('requestAutoSubmitDrawing');

        group.timerTimeout = setTimeout(() => {
            finishDrawingPhase(gid);
        }, 600);
    }

    socket.on('startDrawingRound', ({ prompt, duration }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'draw') {
            clearTimeout(group.timerTimeout);
            group.drawPhase = 'drawing';
            group.drawPrompt = prompt && prompt.trim() ? prompt.trim() : 'Freies Meisterwerk';
            const timeLimit = parseInt(duration) || group.drawTimeLimit || 60;
            group.drawTimeLimit = timeLimit;
            group.drawings = [];
            group.drawVotes = {};
            group.drawResults = null;
            group.timerEndsAt = Date.now() + timeLimit * 1000;

            const activeCount = getConnectedPlayers(group).length || group.players.length;
            io.to(gid).emit('drawingRoundStarted', {
                prompt: group.drawPrompt,
                duration: timeLimit,
                totalPlayers: activeCount
            });

            group.timerTimeout = setTimeout(() => {
                requestAndFinishDrawingPhase(gid);
            }, timeLimit * 1000);
        }
    });

    socket.on('submitDrawing', ({ dataUrl }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'draw') {
            const player = group.players.find(p => p.id === socket.clientId);
            if (player) {
                group.drawings = group.drawings.filter(d => d.playerId !== player.id);
                group.drawings.push({
                    id: 'art_' + Math.random().toString(36).substr(2, 9),
                    playerId: player.id,
                    playerName: player.name,
                    playerColor: player.color,
                    dataUrl: dataUrl,
                    votesFirst: 0,
                    votesSecond: 0,
                    votesThird: 0,
                    totalScore: 0
                });

                const activeCount = getConnectedPlayers(group).length || group.players.length;
                io.to(gid).emit('drawingProgressUpdate', {
                    submittedCount: group.drawings.length,
                    totalPlayers: activeCount
                });

                if (group.drawPhase === 'drawing' && activeCount > 0 && group.drawings.length >= activeCount) {
                    finishDrawingPhase(gid);
                }
            }
        }
    });

    socket.on('endDrawingPhaseEarly', () => {
        const gid = socket.groupId;
        requestAndFinishDrawingPhase(gid);
    });

    socket.on('submitVote', ({ firstId, secondId, thirdId }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'draw' && group.drawPhase === 'voting') {
            const player = group.players.find(p => p.id === socket.clientId);
            if (player) {
                const myDrawing = group.drawings.find(d => d.playerId === player.id);
                if (myDrawing && (firstId === myDrawing.id || secondId === myDrawing.id || thirdId === myDrawing.id)) {
                    return;
                }

                group.drawVotes[player.id] = { firstId, secondId, thirdId };
                const activeCount = getConnectedPlayers(group).length || group.players.length;

                io.to(gid).emit('voteProgressUpdate', {
                    votedCount: Object.keys(group.drawVotes).length,
                    totalPlayers: activeCount
                });
            }
        }
    });

    socket.on('revealDrawResults', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'draw') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.drawPhase = 'reveal';

            group.drawings.forEach(d => {
                d.votesFirst = 0;
                d.votesSecond = 0;
                d.votesThird = 0;
                d.totalScore = 0;
            });

            const voteRanks = group.drawVoteRanks || 2;
            let p1 = 2, p2 = 1, p3 = 0;
            if (voteRanks === 1) {
                p1 = 1; p2 = 0; p3 = 0;
            } else if (voteRanks === 3) {
                p1 = 3; p2 = 2; p3 = 1;
            }

            Object.values(group.drawVotes).forEach(vote => {
                if (vote.firstId) {
                    const d = group.drawings.find(item => item.id === vote.firstId);
                    if (d) {
                        d.votesFirst++;
                        d.totalScore += p1;
                    }
                }
                if (voteRanks >= 2 && vote.secondId) {
                    const d = group.drawings.find(item => item.id === vote.secondId);
                    if (d) {
                        d.votesSecond++;
                        d.totalScore += p2;
                    }
                }
                if (voteRanks >= 3 && vote.thirdId) {
                    const d = group.drawings.find(item => item.id === vote.thirdId);
                    if (d) {
                        d.votesThird++;
                        d.totalScore += p3;
                    }
                }
            });

            if (group.scoreMode === 'standard') {
                group.drawings.forEach(d => {
                    const player = group.players.find(p => p.id === d.playerId);
                    if (player && d.totalScore > 0) {
                        player.points += d.totalScore;
                    }
                });
            }

            const sorted = [...group.drawings].sort((a, b) => b.totalScore - a.totalScore);

            let currentRank = 1;
            sorted.forEach((d, idx) => {
                if (idx > 0 && d.totalScore < sorted[idx - 1].totalScore) {
                    currentRank = idx + 1;
                }
                d.rank = currentRank;
            });

            const results = sorted.map(d => ({
                id: d.id,
                number: d.number,
                dataUrl: d.dataUrl,
                artistName: d.playerName,
                artistColor: d.playerColor,
                votesFirst: d.votesFirst,
                votesSecond: d.votesSecond,
                votesThird: d.votesThird,
                totalScore: d.totalScore,
                rank: d.rank
            }));

            group.drawResults = {
                prompt: group.drawPrompt,
                results: results,
                voteRanks: voteRanks,
                scoreMode: group.scoreMode
            };

            io.to(gid).emit('drawResultsRevealed', group.drawResults);
            io.to(gid).emit('updatePlayerList', group.players);
        }
    });

    socket.on('resetDrawRound', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'draw') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.drawPhase = 'idle';
            group.drawings = [];
            group.drawVotes = {};
            group.drawResults = null;
            io.to(gid).emit('drawRoundReset');
        }
    });

    /* Lie Mode Handlers (Nobody's Perfect / Fibbage) */
    function finishLieWritingPhase(gid) {
        const group = groups[gid];
        if (!group || group.mode !== 'lie' || group.liePhase !== 'writing') return;
        clearTimeout(group.timerTimeout);
        group.timerEndsAt = null;
        group.liePhase = 'voting';

        const answers = [];
        group.players.forEach(p => {
            const txt = (p.currentLie || '').trim();
            answers.push({
                id: 'lie_' + p.id,
                text: txt || '-',
                isCorrect: false,
                playerId: p.id,
                playerName: p.name,
                playerColor: p.color
            });
        });

        const correctTxt = (group.lieCorrectAnswer || '').trim() || 'Die Wahrheit';
        answers.push({
            id: 'lie_correct',
            text: correctTxt,
            isCorrect: true,
            playerId: 'controller',
            playerName: 'Wahrheit',
            playerColor: '#22c55e'
        });

        group.lieAnswers = [...answers].sort(() => Math.random() - 0.5);
        group.lieVotes = {};

        const clientAnswers = group.lieAnswers.map(a => ({
            id: a.id,
            text: a.text,
            authorId: a.playerId
        }));

        io.to(gid).emit('startLieVotingPhase', {
            answers: clientAnswers
        });
    }

    socket.on('startLieRound', ({ correctAnswer, duration }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'lie') {
            clearTimeout(group.timerTimeout);
            group.liePhase = 'writing';
            group.lieCorrectAnswer = (correctAnswer || '').trim();
            group.lieAnswers = [];
            group.lieVotes = {};
            group.lieResults = null;
            group.players.forEach(p => { p.currentLie = ''; });
            const timeLimit = parseInt(duration) || group.lieTimeLimit || 45;
            group.lieTimeLimit = timeLimit;
            group.timerEndsAt = Date.now() + timeLimit * 1000;

            const activeCount = getConnectedPlayers(group).length || group.players.length;
            io.to(gid).emit('lieRoundStarted', {
                duration: timeLimit,
                totalPlayers: activeCount
            });

            group.timerTimeout = setTimeout(() => {
                group.timerEndsAt = null;
                io.to(gid).emit('requestAutoSubmitLie');
                group.timerTimeout = setTimeout(() => {
                    finishLieWritingPhase(gid);
                }, 500);
            }, timeLimit * 1000);
        }
    });

    socket.on('submitLieAnswer', ({ text }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'lie' && group.liePhase === 'writing') {
            const player = group.players.find(p => p.id === socket.clientId);
            if (player) {
                player.currentLie = (text || '').trim();
                const submittedCount = group.players.filter(p => (p.currentLie || '').trim().length > 0).length;
                const activeCount = getConnectedPlayers(group).length || group.players.length;
                io.to(gid).emit('lieProgressUpdate', {
                    submittedCount,
                    totalPlayers: activeCount
                });
            }
        }
    });

    socket.on('endLieWritingEarly', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'lie' && group.liePhase === 'writing') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            io.to(gid).emit('requestAutoSubmitLie');
            group.timerTimeout = setTimeout(() => {
                finishLieWritingPhase(gid);
            }, 500);
        }
    });

    socket.on('submitLieVote', ({ answerId }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'lie' && group.liePhase === 'voting') {
            const player = group.players.find(p => p.id === socket.clientId);
            if (player) {
                const myAnswer = group.lieAnswers.find(a => a.playerId === player.id);
                if (myAnswer && myAnswer.id === answerId) return;

                group.lieVotes[player.id] = answerId;
                const votedCount = Object.keys(group.lieVotes).length;
                const activeCount = getConnectedPlayers(group).length || group.players.length;
                io.to(gid).emit('lieVoteProgressUpdate', {
                    votedCount,
                    totalPlayers: activeCount
                });
            }
        }
    });

    socket.on('revealLieResults', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'lie') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.liePhase = 'reveal';

            group.lieAnswers.forEach(a => {
                const voters = Object.entries(group.lieVotes)
                    .filter(([, ansId]) => ansId === a.id)
                    .map(([voterId]) => {
                        const voterPlayer = group.players.find(p => p.id === voterId);
                        return voterPlayer ? { name: voterPlayer.name, color: voterPlayer.color } : null;
                    })
                    .filter(Boolean);
                a.voters = voters;
            });

            if (group.scoreMode === 'standard') {
                group.lieAnswers.forEach(a => {
                    if (a.isCorrect) {
                        a.voters.forEach(v => {
                            const p = group.players.find(pl => pl.name === v.name);
                            if (p) p.points += 2;
                        });
                    } else {
                        const author = group.players.find(p => p.id === a.playerId);
                        if (author && a.voters.length > 0) {
                            author.points += a.voters.length;
                        }
                    }
                });
            }

            const results = group.lieAnswers.map(a => ({
                id: a.id,
                text: a.text,
                isCorrect: a.isCorrect,
                authorName: a.isCorrect ? 'Die Wahrheit' : a.playerName,
                authorColor: a.isCorrect ? '#22c55e' : a.playerColor,
                playerName: a.playerName,
                playerColor: a.playerColor,
                voters: a.voters
            }));

            group.lieResults = {
                results: results,
                answers: results,
                correctAnswer: group.lieCorrectAnswer,
                scoreMode: group.scoreMode
            };

            io.to(gid).emit('lieResultsRevealed', group.lieResults);

            if (group.scoreMode === 'standard') {
                setTimeout(() => {
                    const grp = groups[gid];
                    if (grp) {
                        io.to(gid).emit('updatePlayerList', grp.players);
                    }
                }, 1000);
            }
        }
    });

    socket.on('resetLieRound', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'lie') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.liePhase = 'idle';
            group.lieAnswers = [];
            group.lieVotes = {};
            group.lieCorrectAnswer = '';
            group.lieResults = null;
            group.players.forEach(p => { p.currentLie = ''; });
            io.to(gid).emit('lieRoundReset');
        }
    });

    /* Quiz Mode Handlers (Kahoot-Style 4 Fields) */
    function finishQuizPhase(gid) {
        const group = groups[gid];
        if (!group || group.mode !== 'quiz' || group.quizPhase !== 'running') return;
        clearTimeout(group.timerTimeout);
        group.timerEndsAt = null;
        group.quizPhase = 'ended';

        const results = buildQuizResults(group, false);

        io.to(gid).emit('quizEnded', {
            question: group.quizQuestion,
            results: results,
            totalPlayers: getConnectedPlayers(group).length || group.players.length
        });
    }

    socket.on('startQuizRound', ({ question, duration }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'quiz') {
            clearTimeout(group.timerTimeout);
            group.quizPhase = 'running';
            group.quizQuestion = (question || '').trim();
            group.quizAnswers = {};
            group.quizCorrectChoice = null;
            const timeLimit = parseInt(duration) || group.quizTimeLimit || 15;
            group.quizTimeLimit = timeLimit;
            group.timerEndsAt = Date.now() + timeLimit * 1000;

            const activeCount = getConnectedPlayers(group).length || group.players.length;
            io.to(gid).emit('quizRoundStarted', {
                question: group.quizQuestion,
                duration: timeLimit,
                totalPlayers: activeCount
            });

            group.timerTimeout = setTimeout(() => {
                finishQuizPhase(gid);
            }, timeLimit * 1000);
        }
    });

    socket.on('submitQuizChoice', ({ choice }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'quiz' && group.quizPhase === 'running') {
            const player = group.players.find(p => p.id === socket.clientId);
            if (player && ['red', 'blue', 'yellow', 'green'].includes(choice)) {
                if (!group.quizAnswers[player.id]) {
                    group.quizAnswers[player.id] = {
                        playerId: player.id,
                        playerName: player.name,
                        playerColor: player.color,
                        choice: choice,
                        time: Date.now()
                    };

                    const submittedCount = Object.keys(group.quizAnswers).length;
                    const activeCount = getConnectedPlayers(group).length || group.players.length;
                    io.to(gid).emit('quizProgressUpdate', {
                        submittedCount,
                        totalPlayers: activeCount
                    });

                    if (activeCount > 0 && submittedCount >= activeCount) {
                        finishQuizPhase(gid);
                    }
                }
            }
        }
    });

    socket.on('endQuizEarly', () => {
        const gid = socket.groupId;
        finishQuizPhase(gid);
    });

    socket.on('setQuizCorrectChoice', ({ choice }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'quiz' && ['red', 'blue', 'yellow', 'green'].includes(choice)) {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.quizPhase = 'revealed';
            group.quizCorrectChoice = choice;

            const speedPoints = parseInt(group.quizSpeedPoints) || 5;
            const results = buildQuizResults(group, false);

            const correctList = results[choice] || [];
            if (group.scoreMode === 'standard') {
                correctList.forEach((item, index) => {
                    const pts = Math.max(1, speedPoints - index);
                    item.earnedPoints = pts;

                    const player = group.players.find(p => p.id === item.playerId);
                    if (player) {
                        player.points += pts;
                    }
                });
            } else {
                correctList.forEach(item => {
                    item.earnedPoints = 0;
                });
            }

            io.to(gid).emit('quizCorrectRevealed', {
                correctChoice: choice,
                results: results,
                scoreMode: group.scoreMode,
                speedPoints: speedPoints
            });

            if (group.scoreMode === 'standard') {
                setTimeout(() => {
                    const grp = groups[gid];
                    if (grp) {
                        io.to(gid).emit('updatePlayerList', grp.players);
                    }
                }, 1000);
            }
        }
    });

    socket.on('resetQuizRound', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'quiz') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.quizPhase = 'idle';
            group.quizAnswers = {};
            group.quizCorrectChoice = null;
            group.quizQuestion = '';
            io.to(gid).emit('quizRoundReset');
        }
    });

    /* Survival (Überleben) Mode Handlers */
    function initSurvivalState(group) {
        if (!group.survivalLives) group.survivalLives = {};
        if (!group.survivalEliminated) group.survivalEliminated = [];
        const startLives = parseInt(group.survivalStartLives) || 3;
        group.players.forEach(p => {
            if (group.survivalLives[p.id] === undefined) {
                group.survivalLives[p.id] = startLives;
            }
        });
    }

    function transitionToSurvivalVoting(gid) {
        const group = groups[gid];
        if (!group || group.mode !== 'survival' || group.survivalPhase === 'voting') return;
        clearTimeout(group.timerTimeout);
        group.timerEndsAt = null;
        group.survivalPhase = 'voting';
        group.survivalVotes = {};
        group.survivalResults = null;
        const activePlayers = group.players.filter(p => (group.survivalLives[p.id] || 0) > 0);
        io.to(gid).emit('survivalVotingStarted', {
            lives: group.survivalLives,
            eliminated: group.survivalEliminated,
            players: group.players,
            totalActive: activePlayers.length,
            totalPlayers: activePlayers.length,
            votedCount: 0
        });
    }

    socket.on('startSurvivalRound', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'survival') {
            clearTimeout(group.timerTimeout);
            initSurvivalState(group);
            group.survivalVotes = {};
            group.survivalResults = null;

            if (group.survivalType === 'timer') {
                group.survivalPhase = 'running';
                const duration = parseInt(group.survivalTimeLimit) || 180;
                group.timerEndsAt = Date.now() + duration * 1000;
                io.to(gid).emit('survivalRoundStarted', {
                    type: 'timer',
                    survivalType: 'timer',
                    duration: duration,
                    lives: group.survivalLives,
                    eliminated: group.survivalEliminated,
                    startLives: parseInt(group.survivalStartLives) || 3
                });

                group.timerTimeout = setTimeout(() => {
                    transitionToSurvivalVoting(gid);
                }, duration * 1000);
            } else {
                group.survivalPhase = 'running';
                group.timerEndsAt = null;
                io.to(gid).emit('survivalRoundStarted', {
                    type: 'manual',
                    survivalType: 'manual',
                    duration: 0,
                    lives: group.survivalLives,
                    eliminated: group.survivalEliminated,
                    startLives: parseInt(group.survivalStartLives) || 3
                });
            }
        }
    });

    socket.on('endSurvivalTimerEarly', () => {
        const gid = socket.groupId;
        transitionToSurvivalVoting(gid);
    });

    socket.on('submitSurvivalVote', ({ targetPlayerId }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'survival' && group.survivalPhase === 'voting') {
            const voter = group.players.find(p => p.id === socket.clientId);
            if (voter && (group.survivalLives[voter.id] || 0) > 0) {
                if ((group.survivalLives[targetPlayerId] || 0) > 0) {
                    group.survivalVotes[voter.id] = targetPlayerId;
                    const activePlayers = group.players.filter(p => (group.survivalLives[p.id] || 0) > 0);
                    const votedCount = Object.keys(group.survivalVotes).length;
                    io.to(gid).emit('survivalVoteProgressUpdate', {
                        votedCount: votedCount,
                        submittedCount: votedCount,
                        totalActive: activePlayers.length,
                        totalPlayers: activePlayers.length
                    });
                }
            }
        }
    });

    socket.on('revealSurvivalVotes', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'survival' && group.survivalPhase === 'voting') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.survivalPhase = 'reveal';

            const voteCounts = {};
            group.players.forEach(p => { voteCounts[p.id] = 0; });
            Object.values(group.survivalVotes || {}).forEach(targetId => {
                if (voteCounts[targetId] !== undefined) {
                    voteCounts[targetId]++;
                }
            });

            let maxVotes = 0;
            group.players.forEach(p => {
                if ((group.survivalLives[p.id] || 0) > 0 && voteCounts[p.id] > maxVotes) {
                    maxVotes = voteCounts[p.id];
                }
            });

            const losers = [];
            if (maxVotes > 0) {
                group.players.forEach(p => {
                    if ((group.survivalLives[p.id] || 0) > 0 && voteCounts[p.id] === maxVotes) {
                        losers.push(p.id);
                    }
                });
            }

            losers.forEach(pid => {
                group.survivalLives[pid] = Math.max(0, (group.survivalLives[pid] || 1) - 1);
                if (group.survivalLives[pid] === 0) {
                    if (!group.survivalEliminated.find(e => e.playerId === pid)) {
                        const player = group.players.find(p => p.id === pid);
                        const totalPlayers = group.players.length;
                        const rank = totalPlayers - group.survivalEliminated.length;
                        group.survivalEliminated.push({
                            playerId: pid,
                            playerName: player ? player.name : 'Spieler',
                            playerColor: player ? player.color : '#ffffff',
                            rank: rank
                        });
                    }
                }
            });

            const activeRemaining = group.players.filter(p => (group.survivalLives[p.id] || 0) > 0);
            const allFinished = (activeRemaining.length <= 1);

            group.survivalResults = {
                type: 'reveal',
                voteCounts: voteCounts,
                losers: losers,
                lives: group.survivalLives,
                eliminated: group.survivalEliminated,
                allFinished: allFinished
            };

            io.to(gid).emit('survivalVotesRevealed', group.survivalResults);

            if (allFinished) {
                setTimeout(() => {
                    const grp = groups[gid];
                    if (grp && grp.survivalPhase !== 'finished') {
                        endSurvivalGame(gid, grp);
                    }
                }, 1800);
            }
        }
    });

    socket.on('manualDeductSurvivalLife', ({ targetPlayerId }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'survival') {
            initSurvivalState(group);
            if ((group.survivalLives[targetPlayerId] || 0) > 0) {
                group.survivalLives[targetPlayerId] = Math.max(0, group.survivalLives[targetPlayerId] - 1);
                if (group.survivalLives[targetPlayerId] === 0) {
                    if (!group.survivalEliminated.find(e => e.playerId === targetPlayerId)) {
                        const player = group.players.find(p => p.id === targetPlayerId);
                        const totalPlayers = group.players.length;
                        const rank = totalPlayers - group.survivalEliminated.length;
                        group.survivalEliminated.push({
                            playerId: targetPlayerId,
                            playerName: player ? player.name : 'Spieler',
                            playerColor: player ? player.color : '#ffffff',
                            rank: rank
                        });
                    }
                }

                const activeRemaining = group.players.filter(p => (group.survivalLives[p.id] || 0) > 0);
                const allFinished = (activeRemaining.length <= 1);

                io.to(gid).emit('survivalLifeDeducted', {
                    targetPlayerId: targetPlayerId,
                    lives: group.survivalLives,
                    eliminated: group.survivalEliminated,
                    allFinished: allFinished
                });

                if (allFinished) {
                    setTimeout(() => {
                        const grp = groups[gid];
                        if (grp && grp.survivalPhase !== 'finished') {
                            endSurvivalGame(gid, grp);
                        }
                    }, 1200);
                }
            }
        }
    });

    function endSurvivalGame(gid, group) {
        if (!group || group.mode !== 'survival') return;
        clearTimeout(group.timerTimeout);
        group.timerEndsAt = null;
        group.survivalPhase = 'finished';

        const activeRemaining = group.players.filter(p => (group.survivalLives[p.id] || 0) > 0);
        activeRemaining.sort((a, b) => (group.survivalLives[b.id] || 0) - (group.survivalLives[a.id] || 0));

        const placements = [];
        activeRemaining.forEach((p, idx) => {
            placements.push({
                playerId: p.id,
                playerName: p.name,
                playerColor: p.color,
                rank: idx + 1,
                lives: group.survivalLives[p.id] || 0
            });
        });

        const elimSorted = [...group.survivalEliminated].sort((a, b) => a.rank - b.rank);
        elimSorted.forEach(e => {
            if (!placements.find(item => item.playerId === e.playerId)) {
                placements.push({
                    playerId: e.playerId,
                    playerName: e.playerName,
                    playerColor: e.playerColor,
                    rank: e.rank,
                    lives: 0
                });
            }
        });

        const winPoints = parseInt(group.survivalWinPoints) || 5;
        if (group.scoreMode === 'standard') {
            placements.forEach(item => {
                const earned = Math.max(0, winPoints - (item.rank - 1));
                item.earnedPoints = earned;
                const player = group.players.find(p => p.id === item.playerId);
                if (player) {
                    player.points += earned;
                }
            });
        } else {
            placements.forEach(item => { item.earnedPoints = 0; });
        }

        group.survivalResults = {
            type: 'finished',
            placements: placements,
            scoreMode: group.scoreMode,
            winPoints: winPoints
        };

        io.to(gid).emit('survivalGameEnded', group.survivalResults);

        if (group.scoreMode === 'standard') {
            setTimeout(() => {
                const grp = groups[gid];
                if (grp) {
                    io.to(gid).emit('updatePlayerList', grp.players);
                }
            }, 1200);
        }
    }

    socket.on('endSurvivalGameAndScore', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'survival') {
            endSurvivalGame(gid, group);
        }
    });

    socket.on('resetSurvivalRound', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'survival') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.survivalPhase = 'idle';
            group.survivalVotes = {};
            group.survivalEliminated = [];
            group.survivalLives = {};
            group.survivalResults = null;
            const startLives = parseInt(group.survivalStartLives) || 3;
            group.players.forEach(p => { group.survivalLives[p.id] = startLives; });
            io.to(gid).emit('survivalRoundReset', {
                lives: group.survivalLives,
                eliminated: []
            });
        }
    });

    socket.on('startTextTimer', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'text') {
            group.textPhase = 'running';
            group.timerEndsAt = Date.now() + group.textTimeLimit * 1000;
            io.to(gid).emit('textTimerStarted', group.textTimeLimit);
            clearTimeout(group.timerTimeout);
            group.timerTimeout = setTimeout(() => {
                group.timerEndsAt = null;
                group.textPhase = 'locked';
                io.to(gid).emit('lockText', { scoreMode: group.scoreMode });
            }, group.textTimeLimit * 1000);
        }
    });

    socket.on('endTextEarly', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'text') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.textPhase = 'locked';
            io.to(gid).emit('lockText', { scoreMode: group.scoreMode });
        }
    });

    socket.on('resetText', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'text') {
            group.players.forEach(p => { p.currentText = ''; });
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            group.textPhase = 'idle';
            io.to(gid).emit('modeChanged', 'text');
            io.to(gid).emit('updatePlayerList', group.players);
        }
    });

    socket.on('textModeScore', ({ targetId, isWin }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'text') {
            const player = group.players.find(p => p.id === targetId);
            if (player) {
                if (isWin) {
                    player.points += parseInt(group.pointsPerWin);
                } else if (group.minusPointsActive) {
                    player.points -= parseInt(group.minusPointsValue);
                }
                if (!group.allowNegativeScore && player.points < 0) player.points = 0;
            }
            io.to(gid).emit('updatePlayerList', group.players);
        }
    });

    socket.on('updateText', ({ text }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'text') {
            const player = group.players.find(p => p.id === socket.clientId);
            if (player) {
                player.currentText = text;
                io.to(gid).emit('updatePlayerList', group.players);
            }
        }
    });

    socket.on('adjustPoints', ({ targetId, amount }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group) {
            const player = group.players.find(p => p.id === targetId);
            if (player) {
                player.points += parseInt(amount);
                if (!group.allowNegativeScore && player.points < 0) player.points = 0;
            }
            io.to(gid).emit('updatePlayerList', group.players);
        }
    });

    socket.on('buzz', ({ name, color }) => {
        const gid = socket.groupId;
        const group = groups[gid];
        const safeBuzzName = (name || socket.userName || 'ANONYM').toUpperCase();
        const safeBuzzColor = color || socket.userColor || '#0070f3';
        if (group && group.mode === 'buzzer' && !group.locked && !group.bannedUsers.includes(safeBuzzName)) {
            group.locked = true;
            group.lastWinner = safeBuzzName;
            group.lastWinnerColor = safeBuzzColor;
            group.timerEndsAt = group.timeLimit > 0 ? (Date.now() + group.timeLimit * 1000) : null;
            io.to(gid).emit('buzzed', { name: safeBuzzName, color: safeBuzzColor, timeLimit: group.timeLimit });

            if (group.timeLimit > 0) {
                clearTimeout(group.timerTimeout);
                group.timerTimeout = setTimeout(() => {
                    if (group.locked && group.lastWinner === safeBuzzName) {
                        handleBan(gid);
                    }
                }, group.timeLimit * 1000 + 500);
            }
        }
    });

    function handleBan(gid) {
        const group = groups[gid];
        if (group && group.lastWinner) {
            const nameToBan = group.lastWinner;
            if (group.scoreMode === 'standard' && group.minusPointsActive) {
                const player = group.players.find(p => p.name === nameToBan);
                if (player) {
                    player.points -= parseInt(group.minusPointsValue);
                    if (!group.allowNegativeScore && player.points < 0) player.points = 0;
                }
            }
            if (!group.bannedUsers.includes(nameToBan)) {
                group.bannedUsers.push(nameToBan);
            }
            group.lastWinner = null;
            group.lastWinnerColor = null;
            group.locked = false;
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            io.to(gid).emit('updatePlayerList', group.players);
            io.to(gid).emit('userBanned', { bannedName: nameToBan, allBanned: group.bannedUsers });
        }
    }

    socket.on('reset', () => {
        const gid = socket.groupId;
        const group = groups[gid];
        if (group && group.mode === 'buzzer') {
            clearTimeout(group.timerTimeout);
            group.timerEndsAt = null;
            if (group.lastWinner && group.scoreMode === 'standard') {
                const winner = group.players.find(p => p.name === group.lastWinner);
                if (winner) winner.points += parseInt(group.pointsPerWin);
            }
            group.locked = false;
            group.lastWinner = null;
            group.lastWinnerColor = null;
            group.bannedUsers = [];
            io.to(gid).emit('updatePlayerList', group.players);
            io.to(gid).emit('reset');
        }
    });

    socket.on('banAndReset', () => { handleBan(socket.groupId); });

    socket.on('updateSettings', (data) => {
        const gid = socket.groupId;
        if (gid && groups[gid]) {
            Object.assign(groups[gid], {
                timeLimit: data.timeLimitActive ? (parseInt(data.timeLimit) || 0) : 0,
                textTimeLimit: parseInt(data.textTimeLimit) || 30,
                drawTimeLimit: parseInt(data.drawTimeLimit) || 60,
                drawVoteRanks: parseInt(data.drawVoteRanks) || 2,
                lieTimeLimit: parseInt(data.lieTimeLimit) || 45,
                quizTimeLimit: parseInt(data.quizTimeLimit) || 15,
                quizSpeedPoints: Math.max(1, parseInt(data.quizSpeedPoints) || 5),
                survivalTimeLimit: Math.max(10, parseInt(data.survivalTimeLimit) || 180),
                survivalType: data.survivalType === 'manual' ? 'manual' : 'timer',
                survivalStartLives: Math.max(1, parseInt(data.survivalStartLives) || 3),
                survivalWinPoints: Math.max(1, parseInt(data.survivalWinPoints) || 5),
                scoreMode: data.scoreMode,
                pointsPerWin: data.pointsPerWin,
                minusPointsActive: data.minusPointsActive,
                minusPointsValue: data.minusPointsValue,
                allowNegativeScore: data.allowNegativeScore
            });
            io.to(gid).emit('settingsUpdated', {
                timeLimit: groups[gid].timeLimit,
                timeLimitActive: groups[gid].timeLimit > 0,
                textTimeLimit: groups[gid].textTimeLimit,
                drawTimeLimit: groups[gid].drawTimeLimit,
                drawVoteRanks: groups[gid].drawVoteRanks,
                lieTimeLimit: groups[gid].lieTimeLimit,
                quizTimeLimit: groups[gid].quizTimeLimit,
                quizSpeedPoints: groups[gid].quizSpeedPoints,
                survivalTimeLimit: groups[gid].survivalTimeLimit,
                survivalType: groups[gid].survivalType,
                survivalStartLives: groups[gid].survivalStartLives,
                survivalWinPoints: groups[gid].survivalWinPoints,
                scoreMode: groups[gid].scoreMode,
                pointsPerWin: groups[gid].pointsPerWin,
                minusPointsActive: groups[gid].minusPointsActive,
                minusPointsValue: groups[gid].minusPointsValue,
                allowNegativeScore: groups[gid].allowNegativeScore
            });
        }
    });

    socket.on('disconnect', () => {
        const gid = socket.groupId;
        if (!gid || !groups[gid]) return;
        const group = groups[gid];
        let roleChanged = false;

        if (group.masterSocketId === socket.id) {
            group.masterSocketId = null;
            group.masterConnected = false;
            roleChanged = true;
        }
        if (group.controllerSocketId === socket.id) {
            group.controllerSocketId = null;
            group.controllerConnected = false;
            roleChanged = true;
            io.to(gid).emit('controllerPresenceChanged', { hasController: false });
        }

        const player = group.players.find(p => p.socketId === socket.id);
        if (player && socket.userRole === 'player') {
            player.connected = false;
            player.socketId = null;
            player.disconnectedAt = Date.now();
            io.to(gid).emit('updatePlayerList', group.players);
        }

        if (roleChanged) {
            broadcastRoomRoles(gid);
        }

        scheduleRoomCleanupIfEmpty(gid);
    });
});

server.listen(PORT, '0.0.0.0', () => console.log(`Server läuft auf Port ${PORT}`));
