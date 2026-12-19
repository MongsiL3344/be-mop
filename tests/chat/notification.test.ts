import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db.js";
import { addMember, loginAs, seedMessage, setupRoom, truncateAll } from "./helpers.js";

// 테스트에는 실시간 연결이 없으므로 모든 팀원이 '대화방을 보고 있지 않은' 상태다
const CHAT_NOTICE = "「MOP」에 새로운 채팅이 있어요";
const messagesUrl = (roomId: string) => `/chats/${roomId}/messages`;
const noticesOf = (userId: string) =>
  prisma.notification.findMany({ where: { userId, content: CHAT_NOTICE }, select: { content: true } });

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("새 채팅 알림", () => {
  it("다른 팀원이 메시지를 보내면 '「프로젝트명」에 새로운 채팅이 있어요' 알림이 오고, 보낸 사람에게는 오지 않는다", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    const member = await addMember(projectId, ppId, "member");

    const res = await leader.agent.post(messagesUrl(roomId)).send({ content: "안녕하세요" });

    expect(res.status).toBe(201);
    expect(await noticesOf(member.user.id)).toEqual([{ content: CHAT_NOTICE }]);
    expect(await noticesOf(leader.user.id)).toEqual([]);
  });

  it("읽기 전에는 메시지가 여러 개(여러 사람)여도 알림은 1개다", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    const member = await addMember(projectId, ppId, "member");
    const third = await addMember(projectId, ppId, "third");

    await leader.agent.post(messagesUrl(roomId)).send({ content: "하나" });
    await leader.agent.post(messagesUrl(roomId)).send({ content: "둘" });
    await third.agent.post(messagesUrl(roomId)).send({ content: "셋" });

    expect(await noticesOf(member.user.id)).toHaveLength(1);
    // third는 자기가 보내기 전 팀장 메시지로 1개, 팀장은 third 메시지로 1개
    expect(await noticesOf(third.user.id)).toHaveLength(1);
    expect(await noticesOf(leader.user.id)).toHaveLength(1);
  });

  it("최신 메시지를 불러와 읽은 뒤 새 메시지가 오면 알림이 다시 1개 온다", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    const member = await addMember(projectId, ppId, "member");
    await leader.agent.post(messagesUrl(roomId)).send({ content: "하나" });

    // 이전 메시지(before)만 불러온 것은 읽음이 아니다
    const first = await member.agent.get(messagesUrl(roomId));
    expect(first.status).toBe(200);
    await leader.agent.post(messagesUrl(roomId)).send({ content: "둘" });
    expect(await noticesOf(member.user.id)).toHaveLength(2);

    await member.agent.get(`${messagesUrl(roomId)}?before=${first.body.items[0].id}`);
    await leader.agent.post(messagesUrl(roomId)).send({ content: "셋" });
    expect(await noticesOf(member.user.id)).toHaveLength(2);
  });

  it("읽음 기록이 없으면 합류 이후 메시지만 안 읽은 채팅으로 본다(합류 전 메시지는 상관없다)", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    await seedMessage(roomId, leader.user.id, "합류 전", new Date("2026-02-01T00:00:00Z"));
    const member = await addMember(projectId, ppId, "member", new Date("2026-03-01T00:00:00Z"));

    await leader.agent.post(messagesUrl(roomId)).send({ content: "합류 후" });

    expect(await noticesOf(member.user.id)).toHaveLength(1);
  });

  it("내가 보낸 메시지와 합류·퇴장 안내는 안 읽은 채팅으로 치지 않는다", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    const member = await addMember(projectId, ppId, "member", new Date("2026-03-01T00:00:00Z"));
    await seedMessage(roomId, null, "누군가님이 팀에 합류했어요", new Date("2026-03-02T00:00:00Z"));
    await seedMessage(roomId, member.user.id, "내가 쓴 글", new Date("2026-03-03T00:00:00Z"));

    await leader.agent.post(messagesUrl(roomId)).send({ content: "팀장 글" });

    expect(await noticesOf(member.user.id)).toHaveLength(1);
  });

  it("추방된 사람·탈퇴한 사람·팀원이 아닌 사람에게는 오지 않는다", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    const removed = await addMember(projectId, ppId, "removed");
    const deleted = await addMember(projectId, ppId, "deleted");
    const outsider = await loginAs("outsider");
    await leader.agent.post(`/projects/${projectId}/members/${removed.user.id}/remove`).send({ reason: "사유" });
    await prisma.user.update({ where: { id: deleted.user.id }, data: { deletedAt: new Date() } });

    const res = await leader.agent.post(messagesUrl(roomId)).send({ content: "안녕하세요" });

    expect(res.status).toBe(201);
    expect(await noticesOf(removed.user.id)).toEqual([]);
    expect(await noticesOf(deleted.user.id)).toEqual([]);
    expect(await noticesOf(outsider.user.id)).toEqual([]);
  });

  it("대화방마다 따로 센다: 다른 프로젝트의 안 읽은 채팅은 이 대화방 알림을 막지 않는다", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    const member = await addMember(projectId, ppId, "member");
    const otherProject = await prisma.project.create({
      data: {
        leaderId: leader.user.id,
        name: "다른 팀",
        duration: 1,
        meetingType: "ONLINE",
        purpose: "PORTFOLIO",
        members: { create: [{ userId: leader.user.id, role: "LEADER" }, { userId: member.user.id, role: "MEMBER" }] },
      },
    });
    const otherRoom = await prisma.chatRoom.create({ data: { projectId: otherProject.id } });

    await leader.agent.post(messagesUrl(otherRoom.id)).send({ content: "다른 방" });
    await leader.agent.post(messagesUrl(roomId)).send({ content: "이 방" });

    const notices = await prisma.notification.findMany({ where: { userId: member.user.id }, orderBy: { createdAt: "asc" }, select: { content: true } });
    expect(notices).toEqual([{ content: "「다른 팀」에 새로운 채팅이 있어요" }, { content: CHAT_NOTICE }]);
  });
});
