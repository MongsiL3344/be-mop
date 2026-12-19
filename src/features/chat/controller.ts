import { Router } from "express";
import { ZodError } from "zod";
import { requireLogin } from "../../lib/auth.js";
import { chatRoomChannel, roomIdOfChannel } from "../../lib/chat.js";
import { prisma } from "../../lib/db.js";
import { httpError } from "../../lib/errors.js";
import { readSessionUserId } from "../../lib/session.js";
import { io, userChannel } from "../../lib/socket.js";
import { chatRoomParamSchema, joinRoomSchema, listMessagesQuerySchema, sendMessageSchema } from "./dto/request.js";
import { assertChatMember, getChatRoom, listMessages, listMyChatRooms, markChatRead, sendMessage } from "./service.js";

export const chatRouter = Router();

// 내가 참여 중인 대화방 목록
chatRouter.get("/", requireLogin, async (req, res) => {
  res.json(await listMyChatRooms(req.userId));
});

// 대화방 정보와 참여자
chatRouter.get("/:id", requireLogin, async (req, res) => {
  const { id } = chatRoomParamSchema.parse(req.params);
  res.json(await getChatRoom(req.userId, id));
});

// 메시지 목록(합류 이후만, 이전 메시지는 before로 더 불러온다)
chatRouter.get("/:id/messages", requireLogin, async (req, res) => {
  const { id } = chatRoomParamSchema.parse(req.params);
  res.json(await listMessages(req.userId, id, listMessagesQuerySchema.parse(req.query)));
});

// 메시지 보내기. 다른 참여자에게는 실시간 통로로 전달된다
chatRouter.post("/:id/messages", requireLogin, async (req, res) => {
  const { id } = chatRoomParamSchema.parse(req.params);
  res.status(201).json(await sendMessage(req.userId, id, sendMessageSchema.parse(req.body)));
});

// ---- 실시간 통로(socket.io) ----

// 프론트 주소(app.ts의 CLIENT_ORIGIN과 같은 값). 다른 출처에서 온 연결은 받지 않는다
const TRUSTED_ORIGIN = process.env["CLIENT_ORIGIN"] ?? "http://localhost:3000";

// 연결할 때 출처와 로그인(일반 요청과 같은 세션, 탈퇴 제외)을 확인한다. 통과하면 사용자별 채널에 넣는다
io.use((socket, next) => {
  const { origin } = socket.handshake.headers;
  if (origin !== undefined && origin !== TRUSTED_ORIGIN) return next(new Error("허용되지 않은 출처입니다"));
  readSessionUserId(socket.request)
    .then((userId) => (userId ? prisma.user.findFirst({ where: { id: userId, deletedAt: null }, select: { id: true } }) : null))
    .then(async (user) => {
      if (!user) return next(new Error("인증되지 않은 사용자입니다"));
      socket.data.userId = user.id;
      await socket.join(userChannel(user.id));
      next();
    })
    .catch(() => next(new Error("인증을 확인하지 못했습니다")));
});

io.on("connection", (socket) => {
  const userId = socket.data.userId;

  // 대화방 들어가기: 현재 팀원일 때만 그 대화방 메시지를 실시간으로 받는다. 결과는 응답 콜백으로 알려 준다.
  // 실시간 통로에는 errorHandler가 없으므로 검증·확인 오류는 응답 콜백으로 돌려준다
  socket.on("chat:join", (roomId: unknown, ack: unknown) => {
    const reply = (result: { ok: true } | { ok: false; error: string }) => {
      if (typeof ack === "function") ack(result);
    };
    Promise.resolve()
      .then(async () => {
        const id = joinRoomSchema.parse(roomId);
        if (!userId) throw httpError(401, "인증되지 않은 사용자입니다");
        await assertChatMember(userId, id);
        await socket.join(chatRoomChannel(id));
        await markChatRead(userId, id);
        reply({ ok: true });
      })
      .catch((err: unknown) => {
        reply({ ok: false, error: err instanceof ZodError ? "잘못된 요청입니다" : err instanceof Error ? err.message : "들어갈 수 없습니다" });
      });
  });

  // 대화방 나가기(화면을 닫을 때). 들어가 있던 대화방이면 여기까지 읽은 것으로 기록한다. 잘못된 id는 무시한다
  socket.on("chat:leave", (roomId: unknown) => {
    Promise.resolve()
      .then(async () => {
        const channel = chatRoomChannel(joinRoomSchema.parse(roomId));
        if (!socket.rooms.has(channel)) return;
        await socket.leave(channel);
        if (userId) await markChatRead(userId, joinRoomSchema.parse(roomId));
      })
      .catch(() => undefined);
  });

  // 연결이 끊길 때(탭 닫기·새로고침·네트워크 끊김) 열어 두었던 대화방을 여기까지 읽은 것으로 기록한다
  socket.on("disconnecting", () => {
    if (!userId) return;
    for (const channel of socket.rooms) {
      const roomId = roomIdOfChannel(channel);
      if (roomId) markChatRead(userId, roomId).catch((err: unknown) => console.error("채팅 읽음 기록 실패", err));
    }
  });
});
