import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";
import { addMember, loginAs, seedMessage, setupRoom, truncateAll } from "./helpers.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const messagesUrl = (roomId: string) => `/chats/${roomId}/messages`;
const at = (iso: string) => new Date(iso);

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("대화방 생성", () => {
  it("공고를 올리면 프로젝트 대화방이 하나 생기고, 공고를 다시 올리거나 수정해도 그 대화방 그대로다", async () => {
    const { leader, projectId, ppId, recruitmentId, roomId } = await setupRoom();

    await leader.agent.patch(`/recruitments/${recruitmentId}`).send({ title: "수정한 공고" });
    const again = await leader.agent.post("/recruitments").send({
      projectId,
      title: "다시 모집",
      description: "본문",
      positions: [{ projectPositionId: ppId, count: 1 }],
    });

    expect(again.status).toBe(201);
    const rooms = await prisma.chatRoom.findMany({ where: { projectId } });
    expect(rooms.map((r) => r.id)).toEqual([roomId]);
  });

  it("공고를 올린 적 없는 프로젝트에는 대화방이 없어 목록이 비어 있다", async () => {
    const leader = await loginAs("leader");
    await prisma.project.create({
      data: {
        leaderId: leader.user.id,
        name: "공고 없음",
        duration: 1,
        meetingType: "ONLINE",
        purpose: "PORTFOLIO",
        members: { create: { userId: leader.user.id, role: "LEADER" } },
      },
    });

    const res = await leader.agent.get("/chats");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [] });
    expect(await prisma.chatRoom.count()).toBe(0);
  });
});

describe("GET /chats 내 대화방 목록", () => {
  it("현재 팀원인 대화방만, 내가 볼 수 있는 마지막 메시지와 함께 최근 활동 순으로 온다", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    const member = await addMember(projectId, ppId, "member", at("2026-03-01T00:00:00Z"));
    await seedMessage(roomId, leader.user.id, "합류 전 대화", at("2026-02-01T00:00:00Z"));
    // 다른 프로젝트(대화방 있음)의 팀원이 아니면 보이지 않는다
    const other = await loginAs("other");
    const otherProject = await prisma.project.create({
      data: { leaderId: other.user.id, name: "남의 팀", duration: 1, meetingType: "ONLINE", purpose: "PORTFOLIO", members: { create: { userId: other.user.id, role: "LEADER" } } },
    });
    await prisma.chatRoom.create({ data: { projectId: otherProject.id } });

    const forMember = await member.agent.get("/chats");
    const forLeader = await leader.agent.get("/chats");

    expect(forMember.status).toBe(200);
    expect(forMember.body).toEqual({
      items: [{ id: roomId, project: { id: projectId, name: "MOP" }, memberCount: 2, lastMessage: null }],
    });
    expect(forLeader.body.items).toHaveLength(1);
    expect(forLeader.body.items[0].lastMessage).toMatchObject({ content: "합류 전 대화", type: "TEXT", sender: { id: leader.user.id, nickname: "leader", deleted: false } });
  });

  it("로그인하지 않으면 401", async () => {
    expect((await request(app).get("/chats")).status).toBe(401);
  });
});

describe("GET /chats/:id 대화방 정보", () => {
  it("대화방과 현재 참여자(팀장 먼저)를 돌려준다", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    const member = await addMember(projectId, ppId, "member");

    const res = await member.agent.get(`/chats/${roomId}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: roomId,
      project: { id: projectId, name: "MOP" },
      members: [
        { id: leader.user.id, nickname: "leader", deleted: false, role: "LEADER" },
        { id: member.user.id, nickname: "member", deleted: false, role: "MEMBER" },
      ],
    });
  });

  it("401 · 400(uuid 아님) · 404(없음·삭제된 프로젝트) · 403(팀원 아님)", async () => {
    const { leader, projectId, roomId } = await setupRoom();
    const outsider = await loginAs("outsider");

    expect((await request(app).get(`/chats/${roomId}`)).status).toBe(401);
    expect((await leader.agent.get("/chats/abc")).status).toBe(400);
    expect((await leader.agent.get(`/chats/${randomUUID()}`)).status).toBe(404);
    const forbidden = await outsider.agent.get(`/chats/${roomId}`);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toEqual({ error: "대화방 참여자만 이용할 수 있습니다" });
    await prisma.project.update({ where: { id: projectId }, data: { deletedAt: new Date() } });
    expect((await leader.agent.get(`/chats/${roomId}`)).status).toBe(404);
  });
});

describe("GET /chats/:id/messages 메시지 목록", () => {
  it("합류한 시각 이후의 메시지만 시간 순서로 보인다(팀장은 처음부터)", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    await seedMessage(roomId, leader.user.id, "합류 전", at("2026-02-01T00:00:00Z"));
    const member = await addMember(projectId, ppId, "member", at("2026-03-01T00:00:00Z"));
    await seedMessage(roomId, null, "member님이 팀에 합류했어요", at("2026-03-01T00:00:00Z"));
    await seedMessage(roomId, member.user.id, "반가워요", at("2026-03-02T00:00:00Z"));

    const forMember = await member.agent.get(messagesUrl(roomId));
    const forLeader = await leader.agent.get(messagesUrl(roomId));

    expect(forMember.status).toBe(200);
    expect(forMember.body.items.map((m: { content: string }) => m.content)).toEqual(["member님이 팀에 합류했어요", "반가워요"]);
    expect(forMember.body.hasMore).toBe(false);
    expect(forMember.body.items[0]).toEqual({
      id: expect.any(String),
      roomId,
      type: "SYSTEM",
      content: "member님이 팀에 합류했어요",
      createdAt: "2026-03-01T00:00:00.000Z",
      sender: null,
    });
    expect(forLeader.body.items.map((m: { content: string }) => m.content)).toEqual(["합류 전", "member님이 팀에 합류했어요", "반가워요"]);
  });

  it("limit개씩, before로 더 이전 메시지를 불러온다(같은 시각이면 id로 순서를 정한다)", async () => {
    const { leader, roomId } = await setupRoom();
    for (let i = 1; i <= 5; i += 1) {
      await seedMessage(roomId, leader.user.id, `메시지 ${i}`, at(`2026-02-0${i}T00:00:00Z`));
    }

    const first = await leader.agent.get(`${messagesUrl(roomId)}?limit=2`);
    const second = await leader.agent.get(`${messagesUrl(roomId)}?limit=2&before=${first.body.items[0].id}`);
    const third = await leader.agent.get(`${messagesUrl(roomId)}?limit=2&before=${second.body.items[0].id}`);

    expect(first.body.items.map((m: { content: string }) => m.content)).toEqual(["메시지 4", "메시지 5"]);
    expect(first.body.hasMore).toBe(true);
    expect(second.body.items.map((m: { content: string }) => m.content)).toEqual(["메시지 2", "메시지 3"]);
    expect(third.body.items.map((m: { content: string }) => m.content)).toEqual(["메시지 1"]);
    expect(third.body.hasMore).toBe(false);
  });

  it.each([
    ["limit 0", "?limit=0"],
    ["limit 101", "?limit=101"],
    ["before가 uuid 아님", "?before=abc"],
  ])("%s이면 400", async (_name, query) => {
    const { leader, roomId } = await setupRoom();

    expect((await leader.agent.get(`${messagesUrl(roomId)}${query}`)).status).toBe(400);
  });

  it("before가 다른 대화방의 메시지면 400", async () => {
    const { leader, roomId } = await setupRoom();
    const other = await loginAs("other");
    const otherProject = await prisma.project.create({
      data: { leaderId: other.user.id, name: "남의 팀", duration: 1, meetingType: "ONLINE", purpose: "PORTFOLIO" },
    });
    const otherRoom = await prisma.chatRoom.create({ data: { projectId: otherProject.id } });
    const foreign = await seedMessage(otherRoom.id, other.user.id, "남의 메시지", new Date());

    const res = await leader.agent.get(`${messagesUrl(roomId)}?before=${foreign.id}`);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "이 대화방의 메시지가 아닙니다" });
  });

  it("팀원이 아니면 403", async () => {
    const { roomId } = await setupRoom();
    const outsider = await loginAs("outsider");

    expect((await outsider.agent.get(messagesUrl(roomId))).status).toBe(403);
  });
});

describe("POST /chats/:id/messages 메시지 보내기", () => {
  it("201이고, 줄바꿈을 \\n으로 맞추고 앞뒤 공백을 지워 저장한다", async () => {
    const { leader, roomId } = await setupRoom();

    const res = await leader.agent.post(messagesUrl(roomId)).send({ content: "  안녕하세요!\r\nHello 123 (^_^) @#$%  " });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.any(String),
      roomId,
      type: "TEXT",
      content: "안녕하세요!\nHello 123 (^_^) @#$%",
      createdAt: expect.stringMatching(ISO),
      sender: { id: leader.user.id, nickname: "leader", deleted: false },
    });
    const saved = await prisma.chatMessage.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(saved).toMatchObject({ roomId, senderId: leader.user.id, type: "TEXT", content: "안녕하세요!\nHello 123 (^_^) @#$%" });
  });

  it("한글 자음·모음, 키보드 기호 전부, 1000자까지 보낼 수 있다", async () => {
    const { leader, roomId } = await setupRoom();
    const symbols = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

    expect((await leader.agent.post(messagesUrl(roomId)).send({ content: `ㅋㅋㅋ ㅠㅠ ${symbols}` })).status).toBe(201);
    expect((await leader.agent.post(messagesUrl(roomId)).send({ content: "가".repeat(1000) })).status).toBe(201);
  });

  it.each([
    ["빈 메시지", ""],
    ["공백·줄바꿈뿐", "  \n  "],
    ["1001자", "가".repeat(1001)],
    ["이모지", "좋아요 😀"],
    ["하트 기호(이모지)", "고마워요 ❤"],
    ["한자", "漢字"],
    ["일본어", "こんにちは"],
    ["탭", "a\tb"],
    ["문자열이 아님", 123],
  ])("%s이면 400이고 저장되지 않는다", async (_name, content) => {
    const { leader, roomId } = await setupRoom();

    const res = await leader.agent.post(messagesUrl(roomId)).send({ content });

    expect(res.status).toBe(400);
    expect(await prisma.chatMessage.count()).toBe(0);
  });

  it("이모지를 보내면 '한글, 영어, 숫자, 기호만' 안내가 온다", async () => {
    const { leader, roomId } = await setupRoom();

    const res = await leader.agent.post(messagesUrl(roomId)).send({ content: "😀" });

    expect(res.body.issues[0].message).toBe("한글, 영어, 숫자, 기호만 보낼 수 있습니다");
  });

  it("401 · 404 · 403(팀원 아님)이면 저장되지 않는다", async () => {
    const { roomId } = await setupRoom();
    const outsider = await loginAs("outsider");

    expect((await request(app).post(messagesUrl(roomId)).send({ content: "hi" })).status).toBe(401);
    expect((await outsider.agent.post(messagesUrl(randomUUID())).send({ content: "hi" })).status).toBe(404);
    expect((await outsider.agent.post(messagesUrl(roomId)).send({ content: "hi" })).status).toBe(403);
    expect(await prisma.chatMessage.count()).toBe(0);
  });
});

describe("합류·추방과 대화방", () => {
  it("합류 제안을 수락하면 '님이 팀에 합류했어요'가 남고, 새 팀원은 그 안내부터 본다", async () => {
    const { leader, ppId, recruitmentId, roomId } = await setupRoom();
    await seedMessage(roomId, leader.user.id, "합류 전 대화", at("2026-02-01T00:00:00Z"));
    const applicant = await loginAs("newbie");
    const application = await prisma.application.create({
      data: {
        recruitmentId,
        projectPositionId: ppId,
        applicantId: applicant.user.id,
        introduction: "지원합니다",
        status: "OFFERED",
        offeredAt: new Date(),
        offerExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    await prisma.recruitment.update({ where: { id: recruitmentId }, data: { selectionConfirmedAt: new Date() } });

    const accepted = await applicant.agent.post(`/applications/${application.id}/accept`);

    expect(accepted.status).toBe(200);
    const mine = await applicant.agent.get(messagesUrl(roomId));
    expect(mine.body.items.map((m: { type: string; content: string }) => [m.type, m.content])).toEqual([["SYSTEM", "newbie님이 팀에 합류했어요"]]);
    const leaders = await leader.agent.get(messagesUrl(roomId));
    expect(leaders.body.items.map((m: { content: string }) => m.content)).toEqual(["합류 전 대화", "newbie님이 팀에 합류했어요"]);
    // 새 팀원이 보낸 메시지가 그 뒤에 이어진다
    await applicant.agent.post(messagesUrl(roomId)).send({ content: "잘 부탁드려요" });
    expect((await leader.agent.get(messagesUrl(roomId))).body.items.at(-1).content).toBe("잘 부탁드려요");
  });

  it("추방하면 '님이 팀에서 나갔어요'(사유 없음)가 남고, 추방된 사람은 대화방을 볼 수도 보낼 수도 없다", async () => {
    const { leader, projectId, ppId, roomId } = await setupRoom();
    const member = await addMember(projectId, ppId, "member");

    const removed = await leader.agent.post(`/projects/${projectId}/members/${member.user.id}/remove`).send({ reason: "비밀 사유" });

    expect(removed.status).toBe(204);
    const leaders = await leader.agent.get(messagesUrl(roomId));
    expect(leaders.body.items.map((m: { type: string; content: string }) => [m.type, m.content])).toEqual([["SYSTEM", "member님이 팀에서 나갔어요"]]);
    expect(JSON.stringify(leaders.body)).not.toContain("비밀 사유");
    expect((await member.agent.get(messagesUrl(roomId))).status).toBe(403);
    expect((await member.agent.post(messagesUrl(roomId)).send({ content: "hi" })).status).toBe(403);
    expect((await member.agent.get("/chats")).body).toEqual({ items: [] });
  });

  it("대화방이 없는 프로젝트(공고 전)에서 추방해도 시스템 메시지 없이 추방된다", async () => {
    const leader = await loginAs("leader");
    const project = await prisma.project.create({
      data: { leaderId: leader.user.id, name: "공고 없음", duration: 1, meetingType: "ONLINE", purpose: "PORTFOLIO", members: { create: { userId: leader.user.id, role: "LEADER" } } },
    });
    const member = await loginAs("member");
    await prisma.projectMember.create({ data: { projectId: project.id, userId: member.user.id, role: "MEMBER" } });

    const res = await leader.agent.post(`/projects/${project.id}/members/${member.user.id}/remove`).send({ reason: "사유" });

    expect(res.status).toBe(204);
    expect(await prisma.chatMessage.count()).toBe(0);
  });
});
