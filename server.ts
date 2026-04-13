import WebSocket from 'ws';

interface Game {
  id: string;
  players: WebSocket[];
  playerIds: [string, string];
  playerNames: [string, string];
  board: (string | null)[];
  currentPlayer: 'X' | 'O';
  winner: string | null;
  gameOver: boolean;
}

const games: { [key: string]: Game } = {};
const clients: Map<WebSocket, { id: string; name: string; status: 'available' | 'busy' }> = new Map();
const socketById: Map<string, WebSocket> = new Map();
const pendingInvites: Map<string, string> = new Map(); // targetId -> fromId

const wss = new WebSocket.Server({ port: 3001 });

const createId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const safeSend = (ws: WebSocket, payload: object) => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
};

const broadcastOnlineUsers = () => {
  const availableUsers = Array.from(clients.values())
    .filter((client) => client.status === 'available')
    .map((client) => ({ id: client.id, name: client.name }));

  clients.forEach((client, socket) => {
    const usersForClient = availableUsers.filter((user) => user.id !== client.id);
    safeSend(socket, { type: 'online_users', users: usersForClient });
  });
};

const clearPendingInvitesForUser = (userId: string) => {
  pendingInvites.forEach((fromId, targetId) => {
    if (targetId === userId || fromId === userId) {
      pendingInvites.delete(targetId);
    }
  });
};

const startGame = (inviterId: string, inviteeId: string) => {
  const inviterSocket = socketById.get(inviterId);
  const inviteeSocket = socketById.get(inviteeId);
  if (!inviterSocket || !inviteeSocket) return;

  const inviter = clients.get(inviterSocket);
  const invitee = clients.get(inviteeSocket);
  if (!inviter || !invitee) return;
  if (inviter.status === 'busy' || invitee.status === 'busy') return;

  const gameId = createId();
  games[gameId] = {
    id: gameId,
    players: [inviterSocket, inviteeSocket],
    playerIds: [inviterId, inviteeId],
    playerNames: [inviter.name, invitee.name],
    board: Array(9).fill(null),
    currentPlayer: 'X',
    winner: null,
    gameOver: false,
  };

  inviter.status = 'busy';
  invitee.status = 'busy';
  (inviterSocket as any).gameId = gameId;
  (inviteeSocket as any).gameId = gameId;
  clearPendingInvitesForUser(inviterId);
  clearPendingInvitesForUser(inviteeId);

  safeSend(inviterSocket, { type: 'start', player: 'X', gameId, opponentName: invitee.name });
  safeSend(inviteeSocket, { type: 'start', player: 'O', gameId, opponentName: inviter.name });
  broadcastOnlineUsers();
};

wss.on('connection', (ws: WebSocket) => {
  console.log('New client connected');

  ws.on('message', (message: Buffer) => {
    const data = JSON.parse(message.toString());
    console.log('Received:', data);

    switch (data.type) {
      case 'join':
        if (!data.name || typeof data.name !== 'string' || !data.name.trim()) {
          safeSend(ws, { type: 'error', message: 'Please enter a valid name.' });
          break;
        }
        if (clients.has(ws)) {
          safeSend(ws, { type: 'error', message: 'You are already connected.' });
          break;
        }
        const id = createId();
        const name = data.name.trim();
        clients.set(ws, { id, name, status: 'available' });
        socketById.set(id, ws);
        (ws as any).clientId = id;
        safeSend(ws, { type: 'joined', id, name });
        broadcastOnlineUsers();
        break;

      case 'invite_request':
        {
          const requester = clients.get(ws);
          const targetId = data.targetId as string;
          const targetSocket = socketById.get(targetId);
          const targetClient = targetSocket ? clients.get(targetSocket) : null;

          if (!requester || requester.status !== 'available') {
            safeSend(ws, { type: 'error', message: 'You are not available to invite right now.' });
            break;
          }
          if (!targetSocket || !targetClient || targetClient.status !== 'available') {
            safeSend(ws, { type: 'error', message: 'Selected player is no longer available.' });
            broadcastOnlineUsers();
            break;
          }
          if (targetClient.id === requester.id) {
            safeSend(ws, { type: 'error', message: 'You cannot invite yourself.' });
            break;
          }

          pendingInvites.set(targetClient.id, requester.id);
          safeSend(ws, { type: 'invite_sent', toId: targetClient.id, toName: targetClient.name });
          safeSend(targetSocket, { type: 'invite_received', fromId: requester.id, fromName: requester.name });
        }
        break;

      case 'invite_response':
        {
          const responder = clients.get(ws);
          if (!responder) break;
          const fromId = data.fromId as string;
          const accepted = Boolean(data.accepted);
          if (pendingInvites.get(responder.id) !== fromId) {
            safeSend(ws, { type: 'error', message: 'Invite request expired.' });
            break;
          }
          pendingInvites.delete(responder.id);
          const fromSocket = socketById.get(fromId);
          const fromClient = fromSocket ? clients.get(fromSocket) : null;
          if (!fromSocket || !fromClient) {
            safeSend(ws, { type: 'error', message: 'Inviting player is no longer online.' });
            break;
          }

          if (!accepted) {
            safeSend(fromSocket, { type: 'invite_declined', byName: responder.name });
            safeSend(ws, { type: 'invite_result', accepted: false, byName: responder.name });
            break;
          }

          startGame(fromId, responder.id);
        }
        break;

      case 'move':
        const game = games[data.gameId];
        if (game && !game.gameOver && game.currentPlayer === data.player && game.board[data.index] === null) {
          game.board[data.index] = data.player;
          game.currentPlayer = data.player === 'X' ? 'O' : 'X';

          // Check for winner
          const winner = checkWinner(game.board);
          if (winner) {
            game.winner = winner;
            game.gameOver = true;
          } else if (game.board.every(cell => cell !== null)) {
            game.gameOver = true;
          }

          // Broadcast the updated game state to both players with opponent names
          game.players.forEach((playerSocket, idx) => {
            const opponentName = game.playerNames[idx === 0 ? 1 : 0];
            playerSocket.send(JSON.stringify({
              type: 'update',
              board: game.board,
              currentPlayer: game.currentPlayer,
              winner: game.winner,
              gameOver: game.gameOver,
              opponentName,
            }));
          });
        }
        break;

      case 'reset':
        const resetGame = games[data.gameId];
        if (resetGame) {
          resetGame.board = Array(9).fill(null);
          resetGame.currentPlayer = 'X';
          resetGame.winner = null;
          resetGame.gameOver = false;

          resetGame.players.forEach((playerSocket, idx) => {
            const opponentName = resetGame.playerNames[idx === 0 ? 1 : 0];
            playerSocket.send(JSON.stringify({
              type: 'update',
              board: resetGame.board,
              currentPlayer: resetGame.currentPlayer,
              winner: resetGame.winner,
              gameOver: resetGame.gameOver,
              opponentName,
            }));
          });
        }
        break;
    }
  });

  ws.on('close', () => {
    console.log('Client disconnected');
    const client = clients.get(ws);
    if (!client) return;

    clearPendingInvitesForUser(client.id);

    const gameId = (ws as any).gameId as string | undefined;
    if (gameId && games[gameId]) {
      const game = games[gameId];
      const disconnectedIndex = game.players.findIndex((player) => player === ws);
      const otherIndex = disconnectedIndex === 0 ? 1 : 0;
      const otherSocket = game.players[otherIndex];
      const otherClient = clients.get(otherSocket);

      if (otherClient) {
        otherClient.status = 'available';
        (otherSocket as any).gameId = undefined;
        safeSend(otherSocket, {
          type: 'opponent_left',
          message: `${client.name} disconnected. You are back in the lobby.`,
        });
      }
      delete games[gameId];
    }

    clients.delete(ws);
    socketById.delete(client.id);
    broadcastOnlineUsers();
  });
});

function checkWinner(board: (string | null)[]): string | null {
  const lines = [
    [0, 1, 2],
    [3, 4, 5],
    [6, 7, 8],
    [0, 3, 6],
    [1, 4, 7],
    [2, 5, 8],
    [0, 4, 8],
    [2, 4, 6],
  ];
  for (let i = 0; i < lines.length; i++) {
    const [a, b, c] = lines[i];
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return board[a];
    }
  }
  return null;
}

console.log('WebSocket server running on port 3001');