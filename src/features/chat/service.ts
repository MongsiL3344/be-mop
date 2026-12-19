import { broadcastChatMessage, chatMessageSelect, chatRoomChannel, toChatMessage, type ChatMessage } from "../../lib/chat.js";
import { prisma } from "../../lib/db.js";
import { httpError } from "../../lib/errors.js";
import { createNotification } from "../../lib/notification.js";
import { io } from "../../lib/socket.js";
import type { ListMessagesQuery, SendMessageInput } from "./dto/request.js";

const ROOM_NOT_FOUND = "대화방을 찾을 수 없습니다";

/**
 * 대화방에 참여 중인지 확인하고, 내가 볼 수 있는 시작 시각(합류 시각)을 돌려준다.
 * 검사 순서: 대화방 존재(404, 삭제된 프로젝트 포함) → 현재 팀원(403)
 */
export const assertChatMember = async (userId: string, roomId: string) => {
  const room = await prisma.chatRoom.findUnique({
    where: { id: roomId },
    select: {
      id: true,
      project: {
        select: {
          id: true,
          name: true,
          deletedAt: true,
          members: { where: { userId, leftAt: null }, select: { joinedAt: true } },
        },
      },
    },
  });
  if (!room || room.project.deletedAt) throw httpError(404, ROOM_NOT_FOUND);
  const membership = room.project.members[0];
  if (!membership) throw httpError(403, "대화방 참여자만 이용할 수 있습니다");
  return { room, joinedAt: membership.joinedAt };
};

/**
 * 내가 참여 중인 대화방 목록. 대화방이 있고(공고를 올린 적 있음) 내가 현재 팀원인 프로젝트만 담는다.
 * 마지막 메시지는 내가 볼 수 있는 것(합류 이후)만이며, 마지막 메시지(없으면 대화방 생성) 시각의 최신순이다
 */
export const listMyChatRooms = async (userId: string) => {
  const memberships = await prisma.projectMember.findMany({
    where: { userId, leftAt: null, project: { deletedAt: null, chatRoom: { isNot: null } } },
    select: {
      joinedAt: true,
      project: {
        select: {
          id: true,
          name: true,
          chatRoom: { select: { id: true, createdAt: true } },
          _count: { select: { members: { where: { leftAt: null } } } },
        },
      },
    },
  });
  const items = await Promise.all(
    memberships.flatMap(({ joinedAt, project }) => {
      const room = project.chatRoom;
      if (!room) return [];
      return [
        prisma.chatMessage
          .findFirst({
            where: { roomId: room.id, createdAt: { gte: joinedAt } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: chatMessageSelect,
          })
          .then((last) => ({
            id: room.id,
            project: { id: project.id, name: project.name },
            memberCount: project._count.members,
            lastMessage: last ? toChatMessage(last) : null,
            activeAt: last?.createdAt ?? room.createdAt,
          })),
      ];
    }),
  );
  items.sort((a, b) => b.activeAt.getTime() - a.activeAt.getTime());
  return { items: items.map(({ activeAt: _activeAt, ...item }) => item) };
};

// 대화방 정보와 현재 참여자(팀장 먼저, 그다음 합류 순)
export const getChatRoom = async (userId: string, roomId: string) => {
  const { room } = await assertChatMember(userId, roomId);
  const members = await prisma.projectMember.findMany({
    where: { projectId: room.project.id, leftAt: null },
    orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
    select: { role: true, user: { select: { id: true, nickname: true, deletedAt: true } } },
  });
  const leaderFirst = [...members].sort((a, b) => Number(b.role === "LEADER") - Number(a.role === "LEADER"));
  return {
    id: room.id,
    project: { id: room.project.id, name: room.project.name },
    members: leaderFirst.map(({ role, user }) => ({ id: user.id, nickname: user.nickname, deleted: user.deletedAt !== null, role })),
  };
};

/**
 * 메시지 목록. 내가 합류한 시각 이후의 메시지만, before보다 이전 것 중 최신 limit개를 시간 순서(오래된 것 → 새것)로 돌려준다.
 * hasMore가 true면 더 이전 메시지가 있다. before가 이 대화방의 메시지가 아니면 400
 */
export const listMessages = async (userId: string, roomId: string, { before, limit }: ListMessagesQuery) => {
  const { joinedAt } = await assertChatMember(userId, roomId);
  // 최신 메시지를 불러오면(before 없음) 여기까지 읽은 것으로 본다
  if (!before) await markChatRead(userId, roomId);
  let cursor: { createdAt: Date; id: string } | null = null;
  if (before) {
    cursor = await prisma.chatMessage.findFirst({ where: { id: before, roomId }, select: { createdAt: true, id: true } });
    if (!cursor) throw httpError(400, "이 대화방의 메시지가 아닙니다");
  }
  const rows = await prisma.chatMessage.findMany({
    where: {
      roomId,
      createdAt: { gte: joinedAt },
      ...(cursor
        ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] }
        : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    select: chatMessageSelect,
  });
  const hasMore = rows.length > limit;
  return { items: rows.slice(0, limit).reverse().map(toChatMessage), hasMore };
};

/**
 * 메시지를 보낸다. 저장한 뒤 대화방에 들어와 있는 연결들에게 바로 전달하고(보낸 사람의 다른 화면 포함),
 * 대화방을 보고 있지 않은 팀원에게는 새 채팅 알림을 보낸다. 알림이 실패해도 보내기는 성공이다
 */
export const sendMessage = async (userId: string, roomId: string, { content }: SendMessageInput) => {
  const { room } = await assertChatMember(userId, roomId);
  const row = await prisma.chatMessage.create({
    data: { roomId, senderId: userId, type: "TEXT", content },
    select: chatMessageSelect,
  });
  const message = toChatMessage(row);
  broadcastChatMessage(message);
  try {
    await notifyNewChat(room.project, message, userId);
  } catch (err) {
    console.error("채팅 알림 실패", err);
  }
  return message;
};

/**
 * 대화방을 지금 시각까지 읽은 것으로 기록한다(대화방에 들어갈 때·나갈 때·최신 메시지를 불러올 때)
 * @example await markChatRead(userId, roomId);
 */
export const markChatRead = async (userId: string, roomId: string) => {
  const now = new Date();
  await prisma.chatRead.upsert({
    where: { roomId_userId: { roomId, userId } },
    create: { roomId, userId, lastReadAt: now },
    update: { lastReadAt: now },
  });
};

/**
 * 새 채팅 알림. 받는 사람: 보낸 사람을 뺀 현재 팀원(탈퇴 제외) 중 지금 대화방을 열어 두지 않은 사람.
 * 안 읽은 채팅이 이미 있으면(이 메시지보다 먼저 온 안 읽은 메시지가 있으면) 알림을 이미 받았으므로 보내지 않는다.
 * 그래서 읽기 전까지는 메시지가 여러 개 와도 대화방마다 알림이 하나다
 */
const notifyNewChat = async (project: { id: string; name: string }, message: ChatMessage, senderId: string) => {
  const members = await prisma.projectMember.findMany({
    where: { projectId: project.id, leftAt: null, userId: { not: senderId }, user: { deletedAt: null } },
    select: { userId: true, joinedAt: true },
  });
  if (members.length === 0) return;

  // 지금 대화방 화면을 열어 둔(실시간 통로로 들어와 있는) 사람은 알림 대상이 아니다
  const sockets = await io.in(chatRoomChannel(message.roomId)).fetchSockets();
  const present = new Set(sockets.map((socket) => socket.data.userId));
  const absent = members.filter((member) => !present.has(member.userId));
  if (absent.length === 0) return;

  const reads = await prisma.chatRead.findMany({
    where: { roomId: message.roomId, userId: { in: absent.map((member) => member.userId) } },
    select: { userId: true, lastReadAt: true },
  });
  const lastReadOf = new Map(reads.map((read) => [read.userId, read.lastReadAt]));
  const createdAt = message.createdAt;

  for (const member of absent) {
    // 읽은 기록이 없으면 합류 시각부터가 안 읽은 채팅이다
    const lastRead = lastReadOf.get(member.userId);
    const since = lastRead && lastRead > member.joinedAt ? lastRead : member.joinedAt;
    const earlierUnread = await prisma.chatMessage.count({
      where: {
        roomId: message.roomId,
        type: "TEXT",
        senderId: { not: member.userId },
        createdAt: { gt: since },
        OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: message.id } }],
      },
    });
    if (earlierUnread > 0) continue;
    try {
      await createNotification(member.userId, `「${project.name}」에 새로운 채팅이 있어요`);
    } catch (err) {
      console.error("채팅 알림 실패", err);
    }
  }
};
