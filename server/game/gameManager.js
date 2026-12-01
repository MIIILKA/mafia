// gameManager.js
import { customAlphabet } from "nanoid";
import { buildRoleDeck, getDefaultDeckConfig, ROLE_INFO, MAFIA_TEAM_ROLES, shuffle } from "./roles.js";

const genCode = customAlphabet("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 5);

export const PHASE = {
  LOBBY: "lobby",
  NIGHT: "night",
  DISCUSSION: "discussion",
  SPEECHES: "speeches",
  VOTING: "voting",
  SHOOTOUT_SPEECHES: "shootout_speeches",
  SHOOTOUT_VOTING: "shootout_voting",
  ENDED: "ended"
};

export const STATUS = {
  ALIVE: "alive",
  KILLED: "killed",
  BANISHED: "banished"
};

export const ABSTAIN_VOTE = "__abstain__";

const DISCUSSION_SECONDS = 60;
const SPEECH_SECONDS = 30;
const VOTING_SECONDS = 30;
const RECONNECT_GRACE_MS = 60_000;

export class GameManager {
  constructor(io) {
    this.io = io;
    this.rooms = new Map();
  }

  createRoom(hostSocketId, hostName, token) {
    let code;
    do {
      code = genCode();
    } while (this.rooms.has(code));

    const room = {
      code,
      hostId: hostSocketId,
      phase: PHASE.LOBBY,
      players: new Map(),
      tokenIndex: new Map(),
      disconnectTimers: new Map(),
      roleConfig: null,
      stats: new Map(),
      nightActions: {},
      nightStep: null,
      nightActiveIds: [],
      seatOrder: [],
      speakerQueue: [],
      speakerIndex: 0,
      currentSpeakerId: null,
      nominatedIds: [],
      nominatedBy: {},
      shootoutIds: [],
      lastMorningReport: null,
      winnerTeam: null,
      leaderId: null,
      votes: {},
      dayNumber: 0,
      log: [],
      nightHistory: [],
      timer: null,
      timerEndsAt: null,
      isPaused: false,
      remainingSeconds: null
    };

    this.rooms.set(code, room);
    this.addPlayer(code, hostSocketId, hostName, token);

    const host = room.players.get(hostSocketId);
    host.role = "host";

    return room;
  }

  addPlayer(code, socketId, name, token) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Кімнати не існує");
    if (room.phase !== PHASE.LOBBY) throw new Error("Гра вже почалась");
    if ([...room.players.values()].some((p) => p.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("Це ім'я вже зайняте в кімнаті");
    }

    room.players.set(socketId, {
      id: socketId,
      name,
      token,
      role: null,
      number: null,
      isMafiaLeader: false,
      status: STATUS.ALIVE,
      isHost: socketId === room.hostId,
      disconnected: false
    });
    if (token) {
      room.tokenIndex.set(token, socketId);
      if (!room.stats.has(token)) {
        room.stats.set(token, { name, games: 0, wins: 0 });
      } else {
        room.stats.get(token).name = name;
      }
    }

    return room;
  }

  leaveRoom(room, socketId) {
    if (!room.players.has(socketId)) throw new Error("Вас немає в цій кімнаті");
    if (room.phase !== PHASE.LOBBY) throw new Error("Вийти можна тільки поки гра не почалась");
    this.finalizeRemoval(room, socketId);
  }

  rejoinRoom(code, token, newSocketId) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Кімнати не існує");
    if (!token) throw new Error("Немає токена сесії");

    const oldSocketId = room.tokenIndex.get(token);
    const player = oldSocketId ? room.players.get(oldSocketId) : null;
    if (!player) throw new Error("Сесію не знайдено");

    if (oldSocketId !== newSocketId) {
      room.players.delete(oldSocketId);
      player.id = newSocketId;
      room.players.set(newSocketId, player);
      room.tokenIndex.set(token, newSocketId);
      if (room.hostId === oldSocketId) room.hostId = newSocketId;

      // Оновлюємо посилання у виставленнях та голосах при зміні сокета
      if (room.nominatedBy[oldSocketId]) {
        room.nominatedBy[newSocketId] = room.nominatedBy[oldSocketId];
        delete room.nominatedBy[oldSocketId];
      }
      for (const [nominator, target] of Object.entries(room.nominatedBy)) {
        if (target === oldSocketId) room.nominatedBy[nominator] = newSocketId;
      }
      room.nominatedIds = room.nominatedIds.map((id) => (id === oldSocketId ? newSocketId : id));
      room.shootoutIds = room.shootoutIds.map((id) => (id === oldSocketId ? newSocketId : id));

      if (room.votes[oldSocketId]) {
        room.votes[newSocketId] = room.votes[oldSocketId];
        delete room.votes[oldSocketId];
      }
      for (const [voter, target] of Object.entries(room.votes)) {
        if (target === oldSocketId) room.votes[voter] = newSocketId;
      }
    }
    player.disconnected = false;

    const timer = room.disconnectTimers.get(oldSocketId);
    if (timer) {
      clearTimeout(timer);
      room.disconnectTimers.delete(oldSocketId);
    }

    this.broadcastState(room);
    this.broadcastHostNotebook(room);
    return room;
  }

  handleDisconnect(socketId) {
    for (const room of this.rooms.values()) {
      const player = room.players.get(socketId);
      if (!player) continue;

      player.disconnected = true;
      this.broadcastState(room);

      const timer = setTimeout(() => {
        const stillThere = room.players.get(socketId);
        if (stillThere && stillThere.disconnected) {
          this.finalizeRemoval(room, socketId);
        }
      }, RECONNECT_GRACE_MS);
      room.disconnectTimers.set(socketId, timer);
      return;
    }
  }

  cleanupPlayerFromVoting(room, removedSocketId) {
    delete room.nominatedBy[removedSocketId];
    for (const [nominator, target] of Object.entries(room.nominatedBy)) {
      if (target === removedSocketId) delete room.nominatedBy[nominator];
    }
    room.nominatedIds = room.nominatedIds.filter((id) => id !== removedSocketId);
    room.shootoutIds = room.shootoutIds.filter((id) => id !== removedSocketId);

    delete room.votes[removedSocketId];
    for (const [voter, target] of Object.entries(room.votes)) {
      if (target === removedSocketId) delete room.votes[voter];
    }
  }

  handleActiveSpeakerRemoved(room, removedSocketId) {
    if (
        (room.phase === PHASE.SPEECHES || room.phase === PHASE.SHOOTOUT_SPEECHES) &&
        room.currentSpeakerId === removedSocketId
    ) {
      room.speakerQueue = room.speakerQueue.filter((id) => id !== removedSocketId);
      room.speakerIndex -= 1;
      this.advanceSpeech(room);
      return true;
    }
    return false;
  }

  finalizeRemoval(room, socketId) {
    const player = room.players.get(socketId);
    if (!player) return;

    room.players.delete(socketId);
    if (player.token) room.tokenIndex.delete(player.token);
    room.disconnectTimers.delete(socketId);
    this.cleanupPlayerFromVoting(room, socketId);

    if (room.players.size === 0) {
      this.clearTimer(room);
      this.rooms.delete(room.code);
      return;
    }

    if (room.hostId === socketId) {
      const next = room.players.keys().next().value;
      room.hostId = next;
      const newHost = room.players.get(next);
      newHost.isHost = true;
      newHost.role = "host";
    }

    room.log.push(`Гравець ${player.name} вийшов з гри.`);

    if (room.phase !== PHASE.LOBBY && room.phase !== PHASE.ENDED) {
      if (this.checkWinCondition(room)) return;
      if (this.handleActiveSpeakerRemoved(room, socketId)) return;
      if (this.checkAllVoted(room)) return;
    }
    this.broadcastState(room);
  }

  getRoom(code) {
    return this.rooms.get(code);
  }

  isPlayerAlive(player) {
    return Boolean(player) && player.status === STATUS.ALIVE;
  }

  isMafiaTeam(player) {
    return Boolean(player) && MAFIA_TEAM_ROLES.includes(player.role);
  }

  gamePlayers(room) {
    return [...room.players.values()].filter((p) => !p.isHost);
  }

  setRoleConfig(room, requesterId, config) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може змінювати склад ролей");
    if (room.phase !== PHASE.LOBBY) throw new Error("Налаштування доступні лише в лобі");
    room.roleConfig = config;
    this.broadcastState(room);
  }

  startGame(code, requesterId) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Кімнати не існує");
    if (room.hostId !== requesterId) throw new Error("Тільки ведучий може почати гру");

    const rawParticipants = this.gamePlayers(room);
    if (rawParticipants.length < 1) throw new Error("Потрібен щонайменше 1 гравець (без ведучого)");

    const participants = shuffle(rawParticipants);
    const activeConfig = room.roleConfig || getDefaultDeckConfig(participants.length);
    const deck = buildRoleDeck(participants.length, activeConfig);

    participants.forEach((p, i) => {
      p.number = i + 1;
      p.role = deck[i];
      p.status = STATUS.ALIVE;
      p.isMafiaLeader = false;
    });

    const host = room.players.get(room.hostId);
    if (host) host.number = null;

    const don = participants.find((p) => p.role === "don");
    const leader = don || participants.find((p) => p.role === "mafia");
    if (leader) {
      leader.isMafiaLeader = true;
      room.leaderId = leader.id;
    }

    room.seatOrder = participants.map((p) => p.id);
    room.dayNumber = 1;
    room.nominatedIds = [];
    room.nominatedBy = {};
    room.shootoutIds = [];
    room.lastMorningReport = null;
    room.winnerTeam = null;
    room.log = [`Гра почалась. Гравців: ${participants.length}.`];
    room.nightHistory = [];

    this.enterDiscussion(room);
  }

  resetToLobby(room, requesterId) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");

    this.clearTimer(room);
    room.phase = PHASE.LOBBY;
    room.nightActions = {};
    room.nightStep = null;
    room.nightActiveIds = [];
    room.seatOrder = [];
    room.speakerQueue = [];
    room.speakerIndex = 0;
    room.currentSpeakerId = null;
    room.nominatedIds = [];
    room.nominatedBy = {};
    room.shootoutIds = [];
    room.lastMorningReport = null;
    room.winnerTeam = null;
    room.leaderId = null;
    room.votes = {};
    room.dayNumber = 0;
    room.isPaused = false;
    room.remainingSeconds = null;
    room.nightHistory = [];

    for (const p of room.players.values()) {
      p.status = STATUS.ALIVE;
      p.number = null;
      p.isMafiaLeader = false;
      p.role = p.isHost ? "host" : null;
    }

    room.log.push("Ведучий повернув усіх у лобі для нової гри.");
    this.broadcastState(room);
    this.broadcastHostNotebook(room);
  }

  transferHost(room, requesterId, targetId) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може передати права");
    if (room.phase !== PHASE.LOBBY && room.phase !== PHASE.ENDED) {
      throw new Error("Передати роль ведучого можна лише в лобі або після завершення гри");
    }

    const oldHost = room.players.get(requesterId);
    const newHost = room.players.get(targetId);
    if (!newHost) throw new Error("Гравця не знайдено");

    if (oldHost) {
      oldHost.isHost = false;
      oldHost.role = null;
    }

    room.hostId = targetId;
    newHost.isHost = true;
    newHost.role = "host";
    newHost.number = null;

    room.log.push(`👑 ${newHost.name} тепер новий Ведучий!`);
    this.broadcastState(room);
    this.broadcastHostNotebook(room);
  }

  // ---------- Ніч ----------

  enterNight(room) {
    room.phase = PHASE.NIGHT;
    room.nightActions = {};
    room.nightStep = "sleep";
    room.nightActiveIds = [];
    room.nominatedIds = [];
    room.nominatedBy = {};
    room.shootoutIds = [];

    room.nightHistory.push({
      day: room.dayNumber,
      mafiaTargetName: null,
      maniacTargetName: null,
      beautyTargetName: null,
      doctorHealName: null,
      sheriffCheck: null,
      donCheck: null,
      killedNames: [],
      votedOutName: null
    });

    room.log.push(`Ніч ${room.dayNumber} настала. Місто засинає.`);
    this.clearTimer(room);
    this.broadcastState(room);
    this.broadcastHostNotebook(room);
  }

  hostAdvanceNight(room, requesterId, step) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");
    if (room.phase !== PHASE.NIGHT) throw new Error("Зараз не ніч");

    if (step === "resolve") {
      this.resolveNight(room);
      return;
    }

    const alive = this.gamePlayers(room).filter((p) => this.isPlayerAlive(p));

    if (step === "sleep") {
      room.nightStep = "sleep";
      room.nightActiveIds = [];
      room.log.push("Усі містяни сплять.");
    } else if (step === "beauty") {
      const beauty = alive.find((p) => p.role === "beauty");
      room.nightStep = "beauty";
      room.nightActiveIds = beauty ? [beauty.id] : [];
      room.log.push("Прокидається Красуня.");
    } else if (step === "mafia") {
      room.nightStep = "mafia";
      room.nightActiveIds = alive.filter((p) => this.isMafiaTeam(p)).map((p) => p.id);
      room.log.push("Прокидається Мафія.");
    } else if (step === "don") {
      const don = alive.find((p) => p.role === "don");
      room.nightStep = "don";
      room.nightActiveIds = don ? [don.id] : [];
      room.log.push("Прокидається Дон.");
    } else if (step === "maniac") {
      const maniac = alive.find((p) => p.role === "maniac");
      room.nightStep = "maniac";
      room.nightActiveIds = maniac ? [maniac.id] : [];
      room.log.push("Прокидається Маніяк.");
    } else if (step === "doctor") {
      const doctor = alive.find((p) => p.role === "doctor");
      room.nightStep = "doctor";
      room.nightActiveIds = doctor ? [doctor.id] : [];
      room.log.push("Прокидається Лікар.");
    } else if (step === "sheriff") {
      const sheriff = alive.find((p) => p.role === "sheriff");
      room.nightStep = "sheriff";
      room.nightActiveIds = sheriff ? [sheriff.id] : [];
      room.log.push("Прокидається Шериф.");
    } else {
      throw new Error("Невідомий крок ночі");
    }

    this.broadcastState(room);
    this.broadcastHostNotebook(room);
  }

  hostSetPhase(room, requesterId, newPhase) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");

    if (newPhase === PHASE.NIGHT) {
      this.enterNight(room);
    } else if (newPhase === PHASE.DISCUSSION) {
      if (room.phase === PHASE.NIGHT) {
        this.resolveNight(room);
      } else {
        this.enterDiscussion(room);
      }
    } else if (newPhase === PHASE.VOTING) {
      this.enterVoting(room);
    }
  }

  currentNightEntry(room) {
    return room.nightHistory.find((e) => e.day === room.dayNumber) || null;
  }

  resolveNight(room) {
    const actions = room.nightActions;
    const blockedId = actions.beautyTarget || null;
    const healedId = actions.doctorHeal || null;
    const entry = this.currentNightEntry(room);

    const doctorPlayer = this.gamePlayers(room).find((p) => p.role === "doctor");
    const effectiveHealId = doctorPlayer && doctorPlayer.id === blockedId ? null : healedId;

    const mafiaTargetId = actions.mafiaTarget || null;
    const maniacPlayer = this.gamePlayers(room).find((p) => p.role === "maniac");
    const maniacTargetId =
        maniacPlayer && maniacPlayer.id === blockedId ? null : actions.maniacTarget || null;

    const victimsToKill = new Set();
    for (const targetId of [mafiaTargetId, maniacTargetId]) {
      if (!targetId) continue;
      if (targetId === effectiveHealId) continue;
      const target = room.players.get(targetId);
      if (!target || !this.isPlayerAlive(target)) continue;
      if (target.role === "immortal") continue;
      victimsToKill.add(target);
    }

    const killedList = [...victimsToKill];
    for (const victim of killedList) {
      victim.status = STATUS.KILLED;
    }

    if (entry) {
      entry.mafiaTargetName = mafiaTargetId ? room.players.get(mafiaTargetId)?.name : null;
      entry.maniacTargetName = maniacTargetId ? room.players.get(maniacTargetId)?.name : null;
      entry.beautyTargetName = blockedId ? room.players.get(blockedId)?.name : null;
      entry.doctorHealName = effectiveHealId ? room.players.get(effectiveHealId)?.name : null;
      entry.killedNames = killedList.map((v) => v.name);
    }

    const sheriffPlayer = this.gamePlayers(room).find((p) => p.role === "sheriff");
    if (actions.sheriffCheck && (!sheriffPlayer || sheriffPlayer.id !== blockedId)) {
      const target = room.players.get(actions.sheriffCheck.targetId);
      const sheriffSocket = actions.sheriffCheck.sheriffId;
      if (target) {
        const isMafia = this.isMafiaTeam(target);
        this.io.to(sheriffSocket).emit("sheriff-result", { targetName: target.name, isMafia });
        if (entry) entry.sheriffCheck = { targetName: target.name, isMafia };
      }
    }

    const donPlayer = this.gamePlayers(room).find((p) => p.role === "don");
    if (actions.donCheck && (!donPlayer || donPlayer.id !== blockedId)) {
      const target = room.players.get(actions.donCheck.targetId);
      const donSocket = actions.donCheck.donId;
      if (target) {
        const isSheriff = target.role === "sheriff";
        this.io.to(donSocket).emit("don-result", { targetName: target.name, isSheriff });
        if (entry) entry.donCheck = { targetName: target.name, isSheriff };
      }
    }

    room.nightStep = null;
    room.nightActiveIds = [];

    const killedSummary =
        killedList.length > 0
            ? killedList.map((v) => `№${v.number} ${v.name}`).join(" та ")
            : null;

    room.lastMorningReport = {
      id: `${room.dayNumber}-${Date.now()}`,
      day: room.dayNumber,
      killedName: killedSummary,
      killedNumber: killedList.length === 1 ? killedList[0].number : null,
      multipleVictims: killedList.length > 1
    };

    if (killedSummary) {
      room.log.push(`Ніч пройшла. Вночі вбито: ${killedSummary}.`);
    } else {
      room.log.push("Ніч пройшла. Усі живі!");
    }

    this.broadcastHostNotebook(room);
    if (this.checkWinCondition(room)) return;

    this.enterDiscussion(room);
  }

  // ---------- День: балаган → виступи → голосування → перестрілка ----------

  enterDiscussion(room) {
    room.phase = PHASE.DISCUSSION;
    room.isPaused = false;
    room.nominatedIds = [];
    room.nominatedBy = {};
    room.shootoutIds = [];
    room.log.push(`День ${room.dayNumber}. Загальне обговорення.`);
    this.setTimer(room, DISCUSSION_SECONDS, () => this.enterSpeeches(room));
    this.broadcastState(room);
  }

  enterSpeeches(room) {
    room.phase = PHASE.SPEECHES;
    room.isPaused = false;
    room.speakerQueue = room.seatOrder.filter((id) => {
      const p = room.players.get(id);
      return p && this.isPlayerAlive(p);
    });
    room.speakerIndex = 0;

    if (room.speakerQueue.length === 0) {
      this.enterVoting(room);
      return;
    }

    room.currentSpeakerId = room.speakerQueue[0];
    const speaker = room.players.get(room.currentSpeakerId);
    room.log.push(`Слово надається гравцю №${speaker?.number} ${speaker?.name}.`);
    this.setTimer(room, SPEECH_SECONDS, () => this.advanceSpeech(room));
    this.broadcastState(room);
  }

  rebuildNominatedIds(room) {
    const uniqueNominated = [];
    for (const id of Object.values(room.nominatedBy)) {
      if (id && !uniqueNominated.includes(id)) {
        const p = room.players.get(id);
        if (p && this.isPlayerAlive(p)) uniqueNominated.push(id);
      }
    }
    room.nominatedIds = uniqueNominated;
  }

  nominatePlayer(room, socketId, targetId) {
    if (room.phase !== PHASE.SPEECHES) throw new Error("Виставляти можна лише під час виступів");
    if (room.currentSpeakerId !== socketId && room.hostId !== socketId) {
      throw new Error("Зараз не ваша черга говорити");
    }
    const target = room.players.get(targetId);
    const speaker = room.players.get(socketId);
    if (!target || target.isHost || !this.isPlayerAlive(target)) {
      throw new Error("Неможливо виставити цього гравця");
    }

    const prevTargetId = room.nominatedBy[socketId];

    // Повторний клік по тому самому гравцю знімає виставлення
    if (prevTargetId === targetId) {
      delete room.nominatedBy[socketId];
      this.rebuildNominatedIds(room);
      room.log.push(
          `↩️ №${speaker?.number} ${speaker?.name} знімає з голосування гравця №${target.number} ${target.name}.`
      );
      this.broadcastState(room);
      return;
    }

    room.nominatedBy[socketId] = targetId;
    this.rebuildNominatedIds(room);

    room.log.push(
        `☝️ №${speaker?.number} ${speaker?.name} виставляє на голосування гравця №${target.number} ${target.name}.`
    );
    this.broadcastState(room);
  }

  advanceSpeech(room) {
    room.speakerIndex += 1;
    if (room.speakerIndex >= room.speakerQueue.length) {
      room.currentSpeakerId = null;
      if (room.phase === PHASE.SHOOTOUT_SPEECHES) {
        this.enterShootoutVoting(room);
      } else {
        this.enterVoting(room);
      }
      return;
    }
    room.currentSpeakerId = room.speakerQueue[room.speakerIndex];
    const speaker = room.players.get(room.currentSpeakerId);
    room.log.push(`Слово надається гравцю №${speaker?.number} ${speaker?.name}.`);
    this.setTimer(room, SPEECH_SECONDS, () => this.advanceSpeech(room));
    this.broadcastState(room);
  }

  enterVoting(room) {
    room.nominatedIds = room.nominatedIds.filter((id) => {
      const p = room.players.get(id);
      return p && this.isPlayerAlive(p);
    });

    if (room.nominatedIds.length === 0) {
      room.log.push("Нікого не було виставлено на голосування — місто переходить у ніч.");
      room.dayNumber += 1;
      this.enterNight(room);
      return;
    }

    room.phase = PHASE.VOTING;
    room.isPaused = false;
    room.currentSpeakerId = null;
    room.votes = {};
    room.log.push(`🗳 Голосування розпочалось! Кандидатів: ${room.nominatedIds.length}.`);
    this.setTimer(room, VOTING_SECONDS, () => this.resolveVoting(room, false));
    this.broadcastState(room);
  }

  enterShootoutSpeeches(room, tiedIds) {
    room.phase = PHASE.SHOOTOUT_SPEECHES;
    room.shootoutIds = tiedIds;
    room.speakerQueue = tiedIds.filter((id) => {
      const p = room.players.get(id);
      return p && this.isPlayerAlive(p);
    });
    room.speakerIndex = 0;
    room.currentSpeakerId = room.speakerQueue[0] || null;

    const names = room.speakerQueue
        .map((id) => {
          const p = room.players.get(id);
          return p ? `№${p.number} ${p.name}` : null;
        })
        .filter(Boolean)
        .join(" та ");

    room.log.push(`⚔️ ПЕРЕСТРІЛКА! Рівність голосів між: ${names}. Кожен отримує 30 сек на виправдання!`);
    this.setTimer(room, SPEECH_SECONDS, () => this.advanceSpeech(room));
    this.broadcastState(room);
  }

  enterShootoutVoting(room) {
    room.phase = PHASE.SHOOTOUT_VOTING;
    room.currentSpeakerId = null;
    room.votes = {};
    room.log.push("⚔️ Повторне голосування (Перестрілка)! Оберіть одного з кандидатів.");
    this.setTimer(room, VOTING_SECONDS, () => this.resolveVoting(room, true));
    this.broadcastState(room);
  }

  skipVoting(room, requesterId) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");
    room.log.push("Ведучий скасував голосування.");
    room.dayNumber += 1;
    this.enterNight(room);
  }

  checkAllVoted(room) {
    if (room.phase !== PHASE.VOTING && room.phase !== PHASE.SHOOTOUT_VOTING) return false;

    const eligibleVoters = this.gamePlayers(room).filter((p) => {
      if (!this.isPlayerAlive(p)) return false;
      // Під час перестрілки не враховуємо гравця, якщо він може голосувати лише за себе (1 на 1 — голосують інші)
      if (room.phase === PHASE.SHOOTOUT_VOTING) {
        const availableTargets = room.shootoutIds.filter((id) => id !== p.id);
        return availableTargets.length > 0;
      }
      return true;
    });

    if (eligibleVoters.length === 0) return false;

    const votedCount = eligibleVoters.filter((p) => Boolean(room.votes[p.id])).length;
    if (votedCount >= eligibleVoters.length) {
      this.resolveVoting(room, room.phase === PHASE.SHOOTOUT_VOTING);
      return true;
    }
    return false;
  }

  resolveVoting(room, isAfterShootout = false) {
    const tally = {};
    let abstainCount = 0;

    for (const targetId of Object.values(room.votes)) {
      if (targetId === ABSTAIN_VOTE) {
        abstainCount += 1;
        continue;
      }
      tally[targetId] = (tally[targetId] || 0) + 1;
    }

    let maxVotes = 0;
    let candidates = [];
    for (const [targetId, count] of Object.entries(tally)) {
      if (count > maxVotes) {
        maxVotes = count;
        candidates = [targetId];
      } else if (count === maxVotes) {
        candidates.push(targetId);
      }
    }

    const entry = this.currentNightEntry(room);

    // Якщо більшість або рівна кількість утрималися — нікого не виганяємо
    if (abstainCount > 0 && abstainCount >= maxVotes) {
      room.log.push(`🕊 Більшість містян вирішила нікого не виганяти (утримались: ${abstainCount}).`);
      if (entry) entry.votedOutName = null;
      this.broadcastHostNotebook(room);
      room.dayNumber += 1;
      this.enterNight(room);
      return;
    }

    // Нічия між 2+ кандидатами -> вмикаємо Перестрілку
    if (candidates.length > 1 && maxVotes > 0 && !isAfterShootout) {
      this.enterShootoutSpeeches(room, candidates);
      return;
    }

    if (candidates.length === 1 && maxVotes > 0) {
      const player = room.players.get(candidates[0]);
      if (player) {
        player.status = STATUS.BANISHED;
        room.log.push(
            `🚪 За результатами голосування вигнано гравця №${player.number} ${player.name} (голосів: ${maxVotes}).`
        );
        if (entry) entry.votedOutName = player.name;
      }
    } else {
      room.log.push("Голоси розділились порівну або ніхто не голосував — ніхто не вигнаний.");
      if (entry) entry.votedOutName = null;
    }

    this.broadcastHostNotebook(room);
    if (this.checkWinCondition(room)) return;

    room.dayNumber += 1;
    this.enterNight(room);
  }

  recordSessionStats(room, winnerTeam) {
    for (const p of this.gamePlayers(room)) {
      if (!p.token) continue;
      if (!room.stats.has(p.token)) {
        room.stats.set(p.token, { name: p.name, games: 0, wins: 0 });
      }
      const stat = room.stats.get(p.token);
      stat.name = p.name;
      stat.games += 1;

      const isMafia = this.isMafiaTeam(p);
      const isManiac = p.role === "maniac";
      const isCitizen = !isMafia && !isManiac;

      if (
          (winnerTeam === "mafia" && isMafia) ||
          (winnerTeam === "maniac" && isManiac) ||
          (winnerTeam === "citizens" && isCitizen)
      ) {
        stat.wins += 1;
      }
    }
  }

  checkWinCondition(room) {
    const alive = this.gamePlayers(room).filter((p) => this.isPlayerAlive(p));
    const aliveMafia = alive.filter((p) => this.isMafiaTeam(p)).length;
    const aliveManiac = alive.filter((p) => p.role === "maniac").length;
    const aliveCitizens = alive.length - aliveMafia - aliveManiac;

    if (aliveManiac > 0 && alive.length <= 2 && aliveMafia === 0) {
      room.phase = PHASE.ENDED;
      room.winnerTeam = "maniac";
      room.log.push("🔪 Маніяк переміг! У місті не залишилось нікого, хто міг би його зупинити.");
      this.recordSessionStats(room, "maniac");
      this.clearTimer(room);
      this.broadcastState(room, true);
      return true;
    }

    if (aliveMafia === 0 && aliveManiac === 0) {
      room.phase = PHASE.ENDED;
      room.winnerTeam = "citizens";
      room.log.push("🏆 Мирні жителі перемогли! Місто очищено від злочинності.");
      this.recordSessionStats(room, "citizens");
      this.clearTimer(room);
      this.broadcastState(room, true);
      return true;
    }

    if (aliveMafia >= aliveCitizens + aliveManiac && aliveManiac === 0) {
      room.phase = PHASE.ENDED;
      room.winnerTeam = "mafia";
      room.log.push("🔫 Мафія перемогла!");
      this.recordSessionStats(room, "mafia");
      this.clearTimer(room);
      this.broadcastState(room, true);
      return true;
    }

    return false;
  }

  // ---------- Таймер ----------

  pauseTimer(room, requesterId) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");
    if (room.isPaused || !room.timerEndsAt) return;

    room.remainingSeconds = Math.max(0, Math.ceil((room.timerEndsAt - Date.now()) / 1000));
    this.clearTimer(room);
    room.isPaused = true;
    this.broadcastState(room);
  }

  resumeTimer(room, requesterId) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");
    if (!room.isPaused) return;

    room.isPaused = false;
    const secondsLeft = room.remainingSeconds || 30;

    if (room.phase === PHASE.DISCUSSION) {
      this.setTimer(room, secondsLeft, () => this.enterSpeeches(room));
    } else if (room.phase === PHASE.SPEECHES || room.phase === PHASE.SHOOTOUT_SPEECHES) {
      this.setTimer(room, secondsLeft, () => this.advanceSpeech(room));
    } else if (room.phase === PHASE.VOTING) {
      this.setTimer(room, secondsLeft, () => this.resolveVoting(room, false));
    } else if (room.phase === PHASE.SHOOTOUT_VOTING) {
      this.setTimer(room, secondsLeft, () => this.resolveVoting(room, true));
    }

    this.broadcastState(room);
  }

  addDiscussionTime(room, requesterId, extraSeconds = 30) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");

    const currentRemaining = room.timerEndsAt ? Math.max(0, Math.ceil((room.timerEndsAt - Date.now()) / 1000)) : 0;
    const newSeconds = (room.isPaused ? (room.remainingSeconds || 0) : currentRemaining) + extraSeconds;

    if (room.isPaused) {
      room.remainingSeconds = newSeconds;
    } else {
      if (room.phase === PHASE.DISCUSSION) {
        this.setTimer(room, newSeconds, () => this.enterSpeeches(room));
      } else if (room.phase === PHASE.SPEECHES || room.phase === PHASE.SHOOTOUT_SPEECHES) {
        this.setTimer(room, newSeconds, () => this.advanceSpeech(room));
      } else if (room.phase === PHASE.VOTING) {
        this.setTimer(room, newSeconds, () => this.resolveVoting(room, false));
      } else if (room.phase === PHASE.SHOOTOUT_VOTING) {
        this.setTimer(room, newSeconds, () => this.resolveVoting(room, true));
      }
    }

    this.broadcastState(room);
  }

  // ---------- Дії, Голосування та Чат ----------

  submitNightAction(room, socketId, payload) {
    const player = room.players.get(socketId);
    if (!player || !this.isPlayerAlive(player) || room.phase !== PHASE.NIGHT) return;

    const target = room.players.get(payload.targetId);
    if (!target || target.isHost) return;

    if (payload.type === "kill") {
      if (!this.isMafiaTeam(player)) return;
      room.nightActions.mafiaTarget = payload.targetId;
      this.broadcastState(room);
    } else if (payload.type === "maniac-kill") {
      if (player.role !== "maniac") return;
      room.nightActions.maniacTarget = payload.targetId;
    } else if (payload.type === "block") {
      if (player.role !== "beauty") return;
      room.nightActions.beautyTarget = payload.targetId;
    } else if (payload.type === "heal") {
      if (player.role !== "doctor") return;
      room.nightActions.doctorHeal = payload.targetId;
    } else if (payload.type === "check") {
      if (player.role !== "sheriff") return;
      room.nightActions.sheriffCheck = { sheriffId: socketId, targetId: payload.targetId };
    } else if (payload.type === "check-sheriff") {
      if (player.role !== "don") return;
      room.nightActions.donCheck = { donId: socketId, targetId: payload.targetId };
    } else {
      return;
    }

    this.broadcastHostNotebook(room);
  }

  submitVote(room, socketId, targetId) {
    const player = room.players.get(socketId);
    if (!player || !this.isPlayerAlive(player)) return;

    if (room.phase === PHASE.VOTING) {
      if (targetId !== ABSTAIN_VOTE) {
        if (targetId === socketId) return; // за себе не голосуємо
        if (!room.nominatedIds.includes(targetId)) return;
      }
      room.votes[socketId] = targetId;
      if (!this.checkAllVoted(room)) {
        this.broadcastState(room);
      }
    } else if (room.phase === PHASE.SHOOTOUT_VOTING) {
      if (targetId === socketId) return;
      if (!room.shootoutIds.includes(targetId)) return;
      room.votes[socketId] = targetId;
      if (!this.checkAllVoted(room)) {
        this.broadcastState(room);
      }
    }
  }

  addChatMessage(room, socketId, text, channel = "public") {
    const player = room.players.get(socketId);
    if (!player) return;

    if (channel === "mafia") {
      if (!this.isMafiaTeam(player) && !player.isHost) return;

      const message = {
        author: player.number ? `№${player.number} ${player.name}` : player.name,
        text: String(text).slice(0, 500),
        alive: this.isPlayerAlive(player) || player.isHost,
        channel: "mafia",
        ts: Date.now()
      };

      for (const [id, p] of room.players) {
        if (this.isMafiaTeam(p) || p.isHost) {
          this.io.to(id).emit("chat-message", message);
        }
      }
      return;
    }

    if (
        (room.phase === PHASE.SPEECHES || room.phase === PHASE.SHOOTOUT_SPEECHES) &&
        !player.isHost &&
        socketId !== room.currentSpeakerId
    ) {
      return;
    }

    const message = {
      author: player.number ? `№${player.number} ${player.name}` : player.name,
      text: String(text).slice(0, 500),
      alive: this.isPlayerAlive(player) || player.isHost,
      channel: "public",
      ts: Date.now()
    };
    this.io.to(room.code).emit("chat-message", message);
  }

  // ---------- Модерація ведучого ----------

  hostSetStatus(room, requesterId, targetId, status) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");
    if (![STATUS.ALIVE, STATUS.KILLED, STATUS.BANISHED].includes(status)) {
      throw new Error("Невідомий статус");
    }
    const target = room.players.get(targetId);
    if (!target || target.isHost) throw new Error("Гравця не знайдено");

    target.status = status;
    if (status !== STATUS.ALIVE) {
      this.cleanupPlayerFromVoting(room, targetId);
    }

    const label = status === STATUS.KILLED ? "вбитим" : status === STATUS.BANISHED ? "вигнаним" : "живим";
    room.log.push(`Ведучий позначив гравця ${target.name} як ${label}.`);

    if (room.phase !== PHASE.LOBBY && room.phase !== PHASE.ENDED) {
      if (this.checkWinCondition(room)) return;
      if (status !== STATUS.ALIVE && this.handleActiveSpeakerRemoved(room, targetId)) return;
      if (status !== STATUS.ALIVE && this.checkAllVoted(room)) return;
    }
    this.broadcastState(room);
  }

  hostKick(room, requesterId, targetId) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");
    const target = room.players.get(targetId);
    if (!target || target.isHost) throw new Error("Гравця не знайдено");

    room.players.delete(targetId);
    if (target.token) room.tokenIndex.delete(target.token);
    this.cleanupPlayerFromVoting(room, targetId);

    room.log.push(`Ведучий вилучив гравця ${target.name} з кімнати.`);
    this.io.to(targetId).emit("kicked-from-room");

    if (room.phase !== PHASE.LOBBY && room.phase !== PHASE.ENDED) {
      if (this.checkWinCondition(room)) return;
      if (this.handleActiveSpeakerRemoved(room, targetId)) return;
      if (this.checkAllVoted(room)) return;
    }
    this.broadcastState(room);
  }

  hostMediaControl(room, requesterId, targetId, action) {
    if (room.hostId !== requesterId) throw new Error("Лише ведучий може це робити");
    if (!room.players.has(targetId)) throw new Error("Гравця не знайдено");
    this.io.to(targetId).emit("forced-media-control", { action });
  }

  // ---------- Блокнотик ведучого ----------

  broadcastHostNotebook(room) {
    if (!room.hostId) return;
    this.io.to(room.hostId).emit("host-notebook", this.buildHostNotebook(room));
  }

  buildHostNotebook(room) {
    const resolveName = (id) => (id ? room.players.get(id)?.name || "?" : "ще не обрано");

    let current = null;
    if (room.phase === PHASE.NIGHT) {
      const a = room.nightActions || {};
      current = {
        day: room.dayNumber,
        step: room.nightStep,
        mafiaTargetName: resolveName(a.mafiaTarget),
        maniacTargetName: resolveName(a.maniacTarget),
        beautyTargetName: resolveName(a.beautyTarget),
        doctorHealName: resolveName(a.doctorHeal),
        sheriffCheck: a.sheriffCheck ? { targetName: resolveName(a.sheriffCheck.targetId) } : null,
        donCheck: a.donCheck ? { targetName: resolveName(a.donCheck.targetId) } : null
      };
    }

    return {
      current,
      history: room.nightHistory.slice().reverse()
    };
  }

  // ---------- Timers ----------

  setTimer(room, seconds, onEnd) {
    this.clearTimer(room);
    room.timerEndsAt = Date.now() + seconds * 1000;
    room.timer = setTimeout(() => {
      onEnd();
    }, seconds * 1000);
  }

  clearTimer(room) {
    if (room.timer) {
      clearTimeout(room.timer);
      room.timer = null;
    }
    room.timerEndsAt = null;
  }

  // ---------- State broadcasting ----------

  broadcastState(room, revealAll = false) {
    for (const [socketId] of room.players) {
      this.io.to(socketId).emit("room-state", this.serializeRoom(room, socketId, revealAll));
    }
  }

  serializeRoom(room, viewerSocketId, revealAll = false) {
    const viewer = room.players.get(viewerSocketId);
    const participantCount = this.gamePlayers(room).length;

    const players = [...room.players.values()]
        .sort((a, b) => (a.number || 999) - (b.number || 999))
        .map((p) => {
          const knowsRole =
              revealAll ||
              (viewer && viewer.isHost) ||
              p.id === viewerSocketId ||
              (viewer && this.isMafiaTeam(viewer) && this.isMafiaTeam(p));

          return {
            id: p.id,
            name: p.name,
            number: p.number,
            alive: p.status === STATUS.ALIVE,
            status: p.status,
            isHost: p.isHost,
            disconnected: Boolean(p.disconnected),
            role: knowsRole ? p.role : null,
            isMafiaLeader: knowsRole ? p.isMafiaLeader : false
          };
        });

    const leaderboard = [...room.stats.values()]
        .filter((s) => s.games > 0)
        .sort((a, b) => b.wins - a.wins || a.games - b.games);

    const aliveVoters = this.gamePlayers(room).filter((p) => this.isPlayerAlive(p));
    const votedCount = aliveVoters.filter((p) => Boolean(room.votes[p.id])).length;

    return {
      code: room.code,
      phase: room.phase,
      dayNumber: room.dayNumber,
      nightStep: room.nightStep,
      currentSpeakerId: room.currentSpeakerId,
      nominatedIds: room.nominatedIds,
      shootoutIds: room.shootoutIds,
      votingProgress:
          room.phase === PHASE.VOTING || room.phase === PHASE.SHOOTOUT_VOTING
              ? { voted: votedCount, total: aliveVoters.length }
              : null,
      mafiaTargetId:
          viewer && (viewer.isHost || this.isMafiaTeam(viewer))
              ? room.nightActions?.mafiaTarget || null
              : null,
      lastMorningReport: room.lastMorningReport,
      winnerTeam: room.winnerTeam,
      roleConfig: room.roleConfig || getDefaultDeckConfig(participantCount),
      leaderboard,
      isPaused: Boolean(room.isPaused),
      players,
      you: viewer
          ? {
            id: viewer.id,
            number: viewer.number,
            role: viewer.role,
            alive: viewer.status === STATUS.ALIVE,
            status: viewer.status,
            isHost: viewer.isHost,
            isMafiaLeader: viewer.isMafiaLeader,
            myVote: room.votes[viewer.id] || null,
            myNomination: room.nominatedBy[viewer.id] || null
          }
          : null,
      log: room.log.slice(-30),
      timerEndsAt: room.isPaused ? Date.now() + (room.remainingSeconds || 0) * 1000 : room.timerEndsAt,
      roleInfo: ROLE_INFO
    };
  }
}