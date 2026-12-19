import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";

const LOGIN = "/users/login";
const RECRUITMENTS = "/recruitments";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const PASSWORD = "password1";

type Tag = { id: string; name: string };
type Body = Record<string, unknown>;

const seedUser = async (nickname: string) =>
  prisma.user.create({
    data: {
      email: `${nickname}@example.com`,
      nickname,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
      // 프로필을 모두 채운 사용자(프로젝트 만들기·공고 등록·지원은 프로필 완성이 필요하다)
      introduction: "안녕하세요",
      links: [`https://example.com/${nickname}`],
      positions: { create: { position: { create: { name: `프로필 포지션 ${nickname}` } } } },
      techStacks: { create: { techStack: { create: { name: `프로필 기술 ${nickname}` } } } },
    },
  });

// 사용자를 만들고 로그인한 agent(세션 쿠키 유지)를 돌려준다
const loginAs = async (nickname = "leader") => {
  const user = await seedUser(nickname);
  const agent = request.agent(app);
  const res = await agent.post(LOGIN).send({ email: user.email, password: PASSWORD });
  expect(res.status).toBe(200);
  return { agent, user };
};

// 이미 만든 사용자로 로그인한 agent
const loginExisting = async (email: string) => {
  const agent = request.agent(app);
  const res = await agent.post(LOGIN).send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return agent;
};

const techStack = (name: string) => prisma.techStack.create({ data: { name } });
const position = (name: string) => prisma.position.create({ data: { name } });

/**
 * 생성 기능을 거친 것처럼 저장소에 프로젝트를 직접 넣는다:
 * 프로젝트, 프로젝트 포지션, 기술 스택 연결, 포지션 없는 팀장 기록
 */
const seedProject = (
  leaderId: string,
  options: { name?: string; techStacks?: Tag[]; positions?: { position: Tag; capacity: number }[] } = {},
) =>
  prisma.project.create({
    data: {
      leaderId,
      name: options.name ?? "MOP",
      description: "개발자 팀 매칭 플랫폼",
      duration: 6,
      meetingType: "ONLINE",
      purpose: "PORTFOLIO",
      techStacks: { create: (options.techStacks ?? []).map((t) => ({ techStackId: t.id })) },
      positions: {
        create: (options.positions ?? []).map((p) => ({ positionId: p.position.id, capacity: p.capacity })),
      },
      members: { create: { userId: leaderId, role: "LEADER" } },
    },
  });

// 합류 기능이 만든 것처럼 팀원(MEMBER) 기록을 저장소에 직접 넣는다. leftAt이 있으면 나간 팀원
const seedMember = (projectId: string, userId: string, projectPositionId: string, leftAt: Date | null = null) =>
  prisma.projectMember.create({ data: { projectId, userId, role: "MEMBER", projectPositionId, leftAt } });

// 프로젝트 안에서 마스터 포지션에 대응하는 프로젝트 포지션
const projectPosition = (projectId: string, positionId: string) =>
  prisma.projectPosition.findFirstOrThrow({ where: { projectId, positionId } });

// 이미 등록된 열린 공고를 저장소에 직접 넣는다
const seedRecruitment = (projectId: string, positions: { projectPositionId: string; count: number }[]) =>
  prisma.recruitment.create({
    data: { projectId, title: "기존 공고", description: "기존 본문", positions: { create: positions } },
  });

const recruitmentCount = () => prisma.recruitment.count();

/** 팀장 로그인 + 포지션 백엔드(정원 3)·프론트엔드(정원 2)를 가진 프로젝트 */
const setup = async () => {
  const { agent, user: leader } = await loginAs("leader");
  const backend = await position("백엔드");
  const frontend = await position("Frontend");
  const react = await techStack("react");
  const node = await techStack("Node.js");
  const project = await seedProject(leader.id, {
    techStacks: [react, node],
    positions: [
      { position: backend, capacity: 3 },
      { position: frontend, capacity: 2 },
    ],
  });
  const backendPP = await projectPosition(project.id, backend.id);
  const frontendPP = await projectPosition(project.id, frontend.id);
  return { agent, leader, project, backend, frontend, react, node, backendPP, frontendPP };
};

const validBody = (projectId: string, projectPositionId: string, overrides: Body = {}): Body => ({
  projectId,
  title: "백엔드 팀원 모집합니다",
  description: "공고 본문",
  positions: [{ projectPositionId, count: 1 }],
  ...overrides,
});

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "recruitment_positions", "recruitments", "project_members", "project_positions", "project_tech_stacks", "projects", "tech_stacks", "positions", "users" RESTART IDENTITY CASCADE',
  );
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("POST /recruitments 공고 등록", () => {
  describe("성공", () => {
    it("팀장이 포지션 2개로 등록하면 201이고 상세와 같은 형태(조회 수 0, 이름순 정렬, 앞뒤 공백 제거)로 응답하며 공고 1행·모집 인원 2행이 저장된다", async () => {
      const { agent, leader, project, react, node, backendPP, frontendPP } = await setup();
      const before = Date.now();

      const res = await agent.post(RECRUITMENTS).send({
        projectId: project.id,
        title: "  백엔드 팀원 모집합니다  ",
        description: "  첫째 줄\n\t둘째 줄  ",
        positions: [
          { projectPositionId: backendPP.id, count: 2 },
          { projectPositionId: frontendPP.id, count: 1 },
        ],
      });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        id: expect.stringMatching(UUID),
        title: "백엔드 팀원 모집합니다",
        description: "첫째 줄\n\t둘째 줄",
        viewCount: 0,
        bumpedAt: expect.stringMatching(ISO),
        closedAt: null,
        selectionConfirmedAt: null,
        editedAt: null,
        createdAt: expect.stringMatching(ISO),
        updatedAt: expect.stringMatching(ISO),
        project: {
          id: project.id,
          name: "MOP",
          description: "개발자 팀 매칭 플랫폼",
          duration: 6,
          meetingType: "ONLINE",
          purpose: "PORTFOLIO",
          leader: { id: leader.id, nickname: "leader" },
          // 대소문자 무시 이름 오름차순: Node.js < react
          techStacks: [
            { id: node.id, name: "Node.js" },
            { id: react.id, name: "react" },
          ],
        },
        // 영문이 한글보다 앞: Frontend < 백엔드
        positions: [
          { projectPositionId: frontendPP.id, name: "Frontend", count: 1 },
          { projectPositionId: backendPP.id, name: "백엔드", count: 2 },
        ],
      });

      const saved = await prisma.recruitment.findUniqueOrThrow({
        where: { id: res.body.id },
        include: { positions: { orderBy: { count: "asc" } } },
      });
      expect(saved).toMatchObject({
        projectId: project.id,
        title: "백엔드 팀원 모집합니다",
        description: "첫째 줄\n\t둘째 줄",
        viewCount: 0,
        closedAt: null,
        deletedAt: null,
      });
      // 끌올 시각은 등록 시각
      expect(saved.bumpedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(saved.bumpedAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      expect(saved.positions).toEqual([
        { recruitmentId: saved.id, projectPositionId: frontendPP.id, count: 1 },
        { recruitmentId: saved.id, projectPositionId: backendPP.id, count: 2 },
      ]);
      expect(await recruitmentCount()).toBe(1);
    });

    it("열린 공고가 이미 있으면 그 공고를 마감하고 새 공고를 등록해 열린 공고는 새 공고 하나뿐이다", async () => {
      const { agent, project, backendPP } = await setup();
      const old = await seedRecruitment(project.id, [{ projectPositionId: backendPP.id, count: 1 }]);

      const res = await agent.post(RECRUITMENTS).send(validBody(project.id, backendPP.id));

      expect(res.status).toBe(201);
      const closed = await prisma.recruitment.findUniqueOrThrow({ where: { id: old.id } });
      expect(closed.closedAt).not.toBeNull();
      // 기존 공고의 모집 인원은 그대로 남는다
      expect(await prisma.recruitmentPosition.count({ where: { recruitmentId: old.id } })).toBe(1);
      const open = await prisma.recruitment.findMany({ where: { projectId: project.id, closedAt: null, deletedAt: null } });
      expect(open.map((r) => r.id)).toEqual([res.body.id]);
      expect(await recruitmentCount()).toBe(2);
    });

    it("모집 인원 상한은 정원 − 현재 팀원 수이며 나간 팀원은 세지 않는다: 정원 3, 현재 팀원 1, 나간 팀원 1이면 2명 모집이 201이다", async () => {
      const { agent, project, backendPP } = await setup();
      const current = await seedUser("current");
      const left = await seedUser("left");
      await seedMember(project.id, current.id, backendPP.id);
      await seedMember(project.id, left.id, backendPP.id, new Date());

      const res = await agent.post(RECRUITMENTS).send(
        validBody(project.id, backendPP.id, { positions: [{ projectPositionId: backendPP.id, count: 2 }] }),
      );

      expect(res.status).toBe(201);
      expect(res.body.positions).toEqual([{ projectPositionId: backendPP.id, name: "백엔드", count: 2 }]);
      expect(await prisma.recruitmentPosition.findMany()).toEqual([
        { recruitmentId: res.body.id, projectPositionId: backendPP.id, count: 2 },
      ]);
    });
  });

  describe("401", () => {
    it("로그인하지 않으면 401이고 아무것도 저장되지 않는다", async () => {
      const leader = await seedUser("leader");
      const backend = await position("백엔드");
      const project = await seedProject(leader.id, { positions: [{ position: backend, capacity: 3 }] });
      const backendPP = await projectPosition(project.id, backend.id);

      const res = await request(app).post(RECRUITMENTS).send(validBody(project.id, backendPP.id));

      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "인증되지 않은 사용자입니다" });
      expect(await recruitmentCount()).toBe(0);
    });
  });

  describe("400 입력 형식", () => {
    const invalidCases: [string, (projectId: string, ppId: string) => Body][] = [
      ["제목이 공백뿐", (p, pp) => validBody(p, pp, { title: "   " })],
      ["제목 101자", (p, pp) => validBody(p, pp, { title: "가".repeat(101) })],
      ["제목에 줄바꿈", (p, pp) => validBody(p, pp, { title: "백엔드\n모집" })],
      ["본문이 빈 문자열", (p, pp) => validBody(p, pp, { description: "" })],
      ["본문 5001자", (p, pp) => validBody(p, pp, { description: "가".repeat(5001) })],
      ["본문에 NUL", (p, pp) => validBody(p, pp, { description: "본문\u0000" })],
      ["포지션 0개", (p, pp) => validBody(p, pp, { positions: [] })],
      [
        "포지션 11개",
        (p, pp) => validBody(p, pp, { positions: Array.from({ length: 11 }, () => ({ projectPositionId: randomUUID(), count: 1 })) }),
      ],
      [
        "같은 포지션 중복",
        (p, pp) =>
          validBody(p, pp, {
            positions: [
              { projectPositionId: pp, count: 1 },
              { projectPositionId: pp, count: 1 },
            ],
          }),
      ],
      ["모집 인원 0", (p, pp) => validBody(p, pp, { positions: [{ projectPositionId: pp, count: 0 }] })],
      ["모집 인원 소수", (p, pp) => validBody(p, pp, { positions: [{ projectPositionId: pp, count: 1.5 }] })],
      ["모집 인원 문자열", (p, pp) => validBody(p, pp, { positions: [{ projectPositionId: pp, count: "1" }] })],
      ["projectId가 UUID 아님", (_p, pp) => validBody("abc", pp)],
      ["positions 누락", (p) => ({ projectId: p, title: "제목", description: "본문" })],
    ];

    it.each(invalidCases)("%s이면 400이고 아무것도 저장되지 않는다", async (_name, makeBody) => {
      const { agent, project, backendPP } = await setup();

      const res = await agent.post(RECRUITMENTS).send(makeBody(project.id, backendPP.id));

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid request");
      expect(await recruitmentCount()).toBe(0);
    });

    it("제목 100자(이모지 100개)와 본문 5000자는 경계 안이라 201이다", async () => {
      const { agent, project, backendPP } = await setup();

      const res = await agent
        .post(RECRUITMENTS)
        .send(validBody(project.id, backendPP.id, { title: "😀".repeat(100), description: "가".repeat(5000) }));

      expect(res.status).toBe(201);
      expect(await recruitmentCount()).toBe(1);
    });

    it("입력 형식 검사가 프로젝트 존재 검사보다 먼저라 형식이 틀리면 없는 프로젝트여도 400이다", async () => {
      const { agent } = await loginAs("leader");

      const res = await agent
        .post(RECRUITMENTS)
        .send({ projectId: randomUUID(), title: "", description: "본문", positions: [{ projectPositionId: randomUUID(), count: 1 }] });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid request");
      expect(await recruitmentCount()).toBe(0);
    });
  });

  describe("404", () => {
    it("없는 프로젝트면 404이고 아무것도 저장되지 않는다", async () => {
      const { agent } = await loginAs("leader");

      const res = await agent.post(RECRUITMENTS).send(validBody(randomUUID(), randomUUID()));

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "프로젝트를 찾을 수 없습니다" });
      expect(await recruitmentCount()).toBe(0);
    });

    it("삭제된 프로젝트면 팀장이어도 404이고 아무것도 저장되지 않는다", async () => {
      const { agent, project, backendPP } = await setup();
      await prisma.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } });

      const res = await agent.post(RECRUITMENTS).send(validBody(project.id, backendPP.id));

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "프로젝트를 찾을 수 없습니다" });
      expect(await recruitmentCount()).toBe(0);
    });
  });

  describe("403", () => {
    it("팀장이 아닌 사용자면 403이고 아무것도 저장되지 않는다", async () => {
      const { project, backendPP } = await setup();
      const { agent: stranger } = await loginAs("stranger");

      const res = await stranger.post(RECRUITMENTS).send(validBody(project.id, backendPP.id));

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "프로젝트 팀장만 공고를 등록할 수 있습니다" });
      expect(await recruitmentCount()).toBe(0);
    });

    it("그 프로젝트의 팀원이어도 팀장이 아니면 403이다", async () => {
      const { project, backendPP } = await setup();
      const member = await seedUser("member");
      await seedMember(project.id, member.id, backendPP.id);
      const memberAgent = await loginExisting(member.email);

      const res = await memberAgent.post(RECRUITMENTS).send(validBody(project.id, backendPP.id));

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "프로젝트 팀장만 공고를 등록할 수 있습니다" });
      expect(await recruitmentCount()).toBe(0);
    });
  });

  describe("400 포지션 소속·모집 인원 상한", () => {
    it("다른 프로젝트의 포지션이 섞여 있으면 400이고 기존 열린 공고는 그대로 열려 있다", async () => {
      const { agent, leader, project, backend, backendPP } = await setup();
      const other = await seedProject(leader.id, { name: "다른 프로젝트", positions: [{ position: backend, capacity: 3 }] });
      const otherPP = await projectPosition(other.id, backend.id);
      const old = await seedRecruitment(project.id, [{ projectPositionId: backendPP.id, count: 1 }]);

      const res = await agent.post(RECRUITMENTS).send(
        validBody(project.id, backendPP.id, {
          positions: [
            { projectPositionId: backendPP.id, count: 1 },
            { projectPositionId: otherPP.id, count: 1 },
          ],
        }),
      );

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "프로젝트에 없는 포지션이 있습니다" });
      expect(await recruitmentCount()).toBe(1);
      expect((await prisma.recruitment.findUniqueOrThrow({ where: { id: old.id } })).closedAt).toBeNull();
    });

    it("존재하지 않는 프로젝트 포지션 id면 400이다", async () => {
      const { agent, project } = await setup();

      const res = await agent.post(RECRUITMENTS).send(validBody(project.id, randomUUID()));

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "프로젝트에 없는 포지션이 있습니다" });
      expect(await recruitmentCount()).toBe(0);
    });

    it("모집 인원이 남은 자리보다 많으면 400이다: 정원 2, 현재 팀원 1이면 2명 모집은 400", async () => {
      const { agent, project, frontendPP, backendPP } = await setup();
      const current = await seedUser("current");
      await seedMember(project.id, current.id, frontendPP.id);

      const res = await agent.post(RECRUITMENTS).send(
        validBody(project.id, backendPP.id, {
          positions: [
            { projectPositionId: backendPP.id, count: 3 },
            { projectPositionId: frontendPP.id, count: 2 },
          ],
        }),
      );

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "모집 인원이 남은 자리보다 많습니다" });
      expect(await recruitmentCount()).toBe(0);
      expect(await prisma.recruitmentPosition.count()).toBe(0);
    });
  });

  describe("409 동시 등록", () => {
    it("같은 프로젝트에 동시에 5번 등록하면 모든 응답이 201 또는 409이고, 열린 공고는 정확히 1개이며, 저장된 공고 수는 201 응답 수와 같다", async () => {
      const { agent, project, backendPP } = await setup();
      await seedRecruitment(project.id, [{ projectPositionId: backendPP.id, count: 1 }]);

      const responses = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          agent.post(RECRUITMENTS).send(validBody(project.id, backendPP.id, { title: `동시 등록 ${i}` })),
        ),
      );

      const statuses = responses.map((r) => r.status);
      expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
      const created = responses.filter((r) => r.status === 201);
      expect(created.length).toBeGreaterThanOrEqual(1);
      for (const r of responses.filter((res) => res.status === 409)) {
        expect(r.body).toEqual({ error: "다른 공고 등록과 충돌했습니다. 다시 시도해 주세요" });
      }
      const open = await prisma.recruitment.findMany({
        where: { projectId: project.id, closedAt: null, deletedAt: null },
      });
      expect(open).toHaveLength(1);
      // 기존 공고 1개 + 201을 받은 요청 수. 409를 받은 요청은 아무것도 남기지 않는다(롤백)
      expect(await prisma.recruitment.count({ where: { projectId: project.id } })).toBe(1 + created.length);
      expect(await prisma.recruitmentPosition.count()).toBe(1 + created.length);
    });
  });
});
