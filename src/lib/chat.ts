import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "./db.js";
import { io, userChannel } from "./socket.js";

// socket.io 방 이름: 대화방마다 하나(그 대화방 화면을 열어 둔 연결들)
const CHAT_CHANNEL_PREFIX = "chat:";
export const chatRoomChannel = (roomId: string) => `${CHAT_CHANNEL_PREFIX}${roomId}`;

// 대화방 채널 이름에서 대화방 id를 꺼낸다. 대화방 채널이 아니면 null
export const roomIdOfChannel = (channel: string) =>
  channel.startsWith(CHAT_CHANNEL_PREFIX) ? channel.slice(CHAT_CHANNEL_PREFIX.length) : null;

// 메시지 응답·실시간 전달에 쓰는 필드
export const chatMessageSelect = {
  id: true,
  roomId: true,
  type: true,
  content: true,
  createdAt: true,
  sender: { select: { id: true, nickname: true, deletedAt: true } },
} satisfies Prisma.ChatMessageSelect;

type ChatMessageRow = Prisma.ChatMessageGetPayload<{ select: typeof chatMessageSelect }>;

// 메시지를 응답 형태로. 시스템 메시지는 sender가 null, 탈퇴한 사람은 deleted: true
export const toChatMessage = ({ sender, ...message }: ChatMessageRow) => ({
  ...message,
  sender: sender ? { id: sender.id, nickname: sender.nickname, deleted: sender.deletedAt !== null } : null,
});

export type ChatMessage = ReturnType<typeof toChatMessage>;

/**
 * 프로젝트 대화방에 시스템 메시지(합류·퇴장 안내)를 남긴다. 대화방이 아직 없으면(공고를 올린 적 없음) 아무것도 하지 않고 null.
 * 팀원 기록을 바꾸는 트랜잭션 안에서 부르면 메시지 시각이 합류 시각과 같아져, 새 팀원이 자기 합류 안내부터 보게 된다.
 * 전달은 트랜잭션이 끝난 뒤 broadcastChatMessage로 한다
 */
export const createSystemMessage = async (tx: Prisma.TransactionClient, projectId: string, content: string) => {
  const room = await tx.chatRoom.findUnique({ where: { projectId }, select: { id: true } });
  if (!room) return null;
  const message = await tx.chatMessage.create({
    data: { roomId: room.id, type: "SYSTEM", content },
    select: chatMessageSelect,
  });
  return toChatMessage(message);
};

// 대화방에 들어와 있는 연결들에게 새 메시지를 보낸다
export const broadcastChatMessage = (message: ChatMessage) => {
  io.to(chatRoomChannel(message.roomId)).emit("chat:message", message);
};

/**
 * 팀에서 빠진 사람의 연결을 대화방에서 바로 빼고, 그 사람의 화면에 대화방에서 빠졌음을 알린다.
 * 대화방이 없으면 아무것도 하지 않는다
 */
export const removeFromChatRoom = async (projectId: string, userId: string) => {
  const room = await prisma.chatRoom.findUnique({ where: { projectId }, select: { id: true } });
  if (!room) return;
  io.in(userChannel(userId)).socketsLeave(chatRoomChannel(room.id));
  io.to(userChannel(userId)).emit("chat:removed", { roomId: room.id });
};
