 const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const rooms = {};
const SEATS = ['N', 'E', 'S', 'W'];
const SUITS = ['C', 'D', 'H', 'S'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const BID_SUITS = ['C', 'D', 'H', 'S', 'NT'];

function generateRoomCode() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

function nextSeat(seat) {
  return SEATS[(SEATS.indexOf(seat) + 1) % 4];
}

function partnerSeat(seat) {
  return SEATS[(SEATS.indexOf(seat) + 2) % 4];
}

function sortHand(hand) {
  const suitOrder = { S: 0, H: 1, C: 2, D: 3 };
  return hand.sort((a, b) => {
    const suitA = a.slice(-1), suitB = b.slice(-1);
    if (suitA !== suitB) return suitOrder[suitA] - suitOrder[suitB];
    return RANKS.indexOf(b.slice(0, -1)) - RANKS.indexOf(a.slice(0, -1));
  });
}

function dealCards() {
  let deck = new Array();
  for (let s of SUITS) {
    for (let r of RANKS) deck.push(r + s);
  }
  deck.sort(() => Math.random() - 0.5);
  return {
    N: sortHand(deck.slice(0, 13)),
    E: sortHand(deck.slice(13, 26)),
    S: sortHand(deck.slice(26, 39)),
    W: sortHand(deck.slice(39, 52)),
  };
}

function isBidHigher(newBid, lastBid) {
  if (!lastBid) return true;
  if (newBid.level !== lastBid.level) return newBid.level > lastBid.level;
  return BID_SUITS.indexOf(newBid.suit) > BID_SUITS.indexOf(lastBid.suit);
}

function determineTrickWinner(trick, trump) {
  let winningPlay = trick.at(0);

  for (let i = 1; i < trick.length; i++) {
    const play = trick.at(i);
    const suit = play.card.slice(-1);
    const winSuit = winningPlay.card.slice(-1);
    const rankVal = RANKS.indexOf(play.card.slice(0, -1));
    const winRankVal = RANKS.indexOf(winningPlay.card.slice(0, -1));

    if (trump !== 'NT' && suit === trump && winSuit !== trump) {
      winningPlay = play;
    } else if (suit === winSuit && rankVal > winRankVal) {
      winningPlay = play;
    }
  }
  return winningPlay.seat;
}

function broadcastState(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;

  if (room.coachId) {
    io.to(room.coachId).emit('game_state', {
      role: 'coach',
      roomCode,
      players: room.players,
      phase: room.phase,
      turn: room.turn,
      bids: room.bids,
      contract: room.contract,
      declarer: room.declarer,
      dummy: room.dummy,
      hands: room.hands,
      trick: room.trick,
      tricksWon: room.tricksWon,
      message: room.message
    });
  }

  for (let seat of SEATS) {
    const p = room.players[seat];
    if (p) {
      const visibleHands = {};
      if (room.hands) {
        visibleHands[seat] = room.hands[seat];
        if (room.phase === 'PLAYING' || room.phase === 'FINISHED') {
          if (room.dummy) visibleHands[room.dummy] = room.hands[room.dummy];
        }
      }
      io.to(p.id).emit('game_state', {
        role: 'player',
        mySeat: seat,
        roomCode,
        players: room.players,
        phase: room.phase,
        turn: room.turn,
        bids: room.bids,
        contract: room.contract,
        declarer: room.declarer,
        dummy: room.dummy,
        hands: visibleHands,
        trick: room.trick,
        tricksWon: room.tricksWon,
        message: room.message
      });
    }
  }
}

io.on('connection', (socket) => {
  socket.on('create_room', (coachName) => {
    const roomCode = generateRoomCode();
    rooms[roomCode] = {
      coachId: socket.id,
      coachName,
      players: { N: null, E: null, S: null, W: null },
      phase: 'LOBBY',
      turn: 'N',
      bids: new Array(),
      contract: null,
      declarer: null,
      dummy: null,
      hands: null,
      trick: new Array(),
      tricksWon: { NS: 0, EW: 0 },
      message: 'รอผู้เล่นเข้าครบ 4 ทิศ แล้วผู้ฝึกสอนกดเริ่มแจกไพ่'
    };
    socket.join(roomCode);
    broadcastState(roomCode);
  });

  socket.on('join_room', ({ roomCode, playerName, seat }) => {
    const room = rooms[roomCode];
    if (!room) return socket.emit('error_msg', 'ไม่พบรหัสห้องนี้');
    if (room.players[seat]) return socket.emit('error_msg', `ทิศ ${seat} มีผู้เล่นนั่งแล้ว`);

    room.players[seat] = { id: socket.id, name: playerName };
    socket.join(roomCode);
    broadcastState(roomCode);
  });

  socket.on('start_game', (roomCode) => {
    const room = rooms[roomCode];
    if (!room || room.coachId !== socket.id) return;

    room.hands = dealCards();
    room.phase = 'BIDDING';
    room.turn = 'N';
    room.bids = new Array();
    room.contract = null;
    room.declarer = null;
    room.dummy = null;
    room.trick = new Array();
    room.tricksWon = { NS: 0, EW: 0 };
    room.message = 'ช่วงประมูล (Bidding): ถึงตาของทิศ N';
    broadcastState(roomCode);
  });

  socket.on('make_bid', ({ roomCode, seat, action, level, suit }) => {
    const room = rooms[roomCode];
    if (!room || room.phase !== 'BIDDING' || room.turn !== seat) return;

    const lastContractBid = [...room.bids].reverse().find(b => b.action === 'BID');

    if (action === 'BID') {
      const newBid = { seat, action: 'BID', level: Number(level), suit };
      if (!isBidHigher(newBid, lastContractBid)) {
        return socket.emit('error_msg', 'ต้องประมูลให้สูงกว่าครั้งก่อนหน้า');
      }
      room.bids.push(newBid);
    } else if (action === 'PASS') {
      room.bids.push({ seat, action: 'PASS' });
    }

    const len = room.bids.length;
    if (len === 4 && room.bids.every(b => b.action === 'PASS')) {
      room.phase = 'FINISHED';
      room.message = 'ทุกคน Pass หมด! กดแจกไพ่ใหม่เพื่อเริ่มตาต่อไป';
      return broadcastState(roomCode);
    }

    if (len >= 4 && lastContractBid) {
      const lastThree = room.bids.slice(-3);
      if (lastThree.every(b => b.action === 'PASS')) {
        const winningTeam = ['N', 'S'].includes(lastContractBid.seat) ? ['N', 'S'] : ['E', 'W'];
        const firstBidOfSuit = room.bids.find(b => b.action === 'BID' && b.suit === lastContractBid.suit && winningTeam.includes(b.seat));
        
        room.contract = lastContractBid;
        room.declarer = firstBidOfSuit.seat;
        room.dummy = partnerSeat(room.declarer);
        room.phase = 'PLAYING';
        room.turn = nextSeat(room.declarer);
        room.message = `สัญญาคือ ${room.contract.level}${room.contract.suit} โดย ${room.declarer} (Dummy: ${room.dummy}) | ถึงตา ${room.turn} ลงไพ่`;
        return broadcastState(roomCode);
      }
    }

    room.turn = nextSeat(seat);
    room.message = `ช่วงประมูล: ถึงตาของทิศ ${room.turn}`;
    broadcastState(roomCode);
  });

  socket.on('play_card', ({ roomCode, seat, card }) => {
    const room = rooms[roomCode];
    if (!room || room.phase !== 'PLAYING') return;

    const activePlayer = (room.turn === room.dummy) ? room.declarer : room.turn;
    if (seat !== activePlayer) return;

    const hand = room.hands[room.turn];
    if (!hand || !hand.includes(card)) return;

    if (room.trick.length > 0) {
      const leadSuit = room.trick.at(0).card.slice(-1);
      const hasLeadSuit = hand.some(c => c.slice(-1) === leadSuit);
      if (hasLeadSuit && card.slice(-1) !== leadSuit) {
        return socket.emit('error_msg', `ต้องลงไพ่ดอก ${leadSuit} ตามไพ่นำ`);
      }
    }

    room.hands[room.turn] = hand.filter(c => c !== card);
    room.trick.push({ seat: room.turn, card });

    if (room.trick.length < 4) {
      room.turn = nextSeat(room.turn);
      room.message = `ถึงตาของทิศ ${room.turn} ${room.turn === room.dummy ? `(เล่นโดย ${room.declarer})` : ''}`;
      broadcastState(roomCode);
    } else {
      const winner = determineTrickWinner(room.trick, room.contract.suit);
      if (['N', 'S'].includes(winner)) room.tricksWon.NS++;
      else room.tricksWon.EW++;

      room.message = `ทิศ ${winner} ชนะตองนี้!`;
      broadcastState(roomCode);

      setTimeout(() => {
        if (!rooms[roomCode]) return;
        room.trick = new Array();
        if (room.tricksWon.NS + room.tricksWon.EW === 13) {
          room.phase = 'FINISHED';
          room.message = `จบเกม! คะแนนตอง NS: ${room.tricksWon.NS} | EW: ${room.tricksWon.EW}`;
        } else {
          room.turn = winner;
          room.message = `ถึงตาของทิศ ${room.turn} ลงไพ่นำตองต่อไป`;
        }
        broadcastState(roomCode);
      }, 2000);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
