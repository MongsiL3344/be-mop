import { broadcastChatMessage, chatMessageSelect, toChatMessage } from "../../lib/chat.js";
import { prisma } from "../../lib/db.js";
import { httpError } from "../../lib/errors.js";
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

// 메시지를 보낸다. 저장한 뒤 대화방에 들어와 있는 연결들에게 바로 전달한다(보낸 사람의 다른 화면 포함)
export const sendMessage = async (userId: string, roomId: string, { content }: SendMessageInput) => {
  await assertChatMember(userId, roomId);
  const row = await prisma.chatMessage.create({
    data: { roomId, senderId: userId, type: "TEXT", content },
    select: chatMessageSelect,
  });
  const message = toChatMessage(row);
  broadcastChatMessage(message);
  return message;
};
