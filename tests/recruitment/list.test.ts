import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";

const RECRUITMENTS = "/recruitments";

const PASSWORD = "password1";

type Tag = { id: string; name: string };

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

const position = (name: string) => prisma.position.create({ data: { name } });

/**
 * 생성 기능을 거친 것처럼 저장소에 프로젝트를 직접 넣는다:
 * 프로젝트, 프로젝트 포지션, 포지션 없는 팀장 기록
 */
const seedProject = (
  leaderId: string,
  options: { name?: string; positions?: { position: Tag; capacity: number }[]; deletedAt?: Date } = {},
) =>
  prisma.project.create({
    data: {
      leaderId,
      name: options.name ?? "MOP",
      description: null,
      duration: 3,
      meetingType: "OFFLINE",
      purpose: "CONTEST",
      deletedAt: options.deletedAt ?? null,
      positions: {
        create: (options.positions ?? []).map((p) => ({ positionId: p.position.id, capacity: p.capacity })),
      },
      members: { create: { userId: leaderId, role: "LEADER" } },
    },
  });

const projectPosition = (projectId: string, positionId: string) =>
  prisma.projectPosition.findFirstOrThrow({ where: { projectId, positionId } });

// 등록 기능을 거친 것처럼 공고를 저장소에 직접 넣는다
const seedRecruitment = (
  projectId: string,
  positions: { projectPositionId: string; count: number }[],
  options: { title?: string; bumpedAt?: Date; closedAt?: Date; deletedAt?: Date } = {},
) =>
  prisma.recruitment.create({
    data: {
      projectId,
      title: options.title ?? "백엔드 팀원 모집합니다",
      description: "공고 본문",
      ...(options.bumpedAt ? { bumpedAt: options.bumpedAt } : {}),
      closedAt: options.closedAt ?? null,
      deletedAt: options.deletedAt ?? null,
      positions: { create: positions },
    },
  });

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "recruitment_positions", "recruitments", "project_members", "project_positions", "project_tech_stacks", "projects", "tech_stacks", "positions", "users" RESTART IDENTITY CASCADE',
  );
});

afterAll(async () => {
  await prisma.$disconnect();
});

/** 팀장과 포지션 백엔드(정원 3)·Frontend(정원 2)를 가진 프로젝트 */
const setupProject = async (nickname = "leader", name = "MOP") => {
  const leader = await seedUser(nickname);
  const backend = await position(`백엔드-${nickname}`);
  const frontend = await position(`Frontend-${nickname}`);
  const project = await seedProject(leader.id, {
    name,
    positions: [
      { position: backend, capacity: 3 },
      { position: frontend, capacity: 2 },
    ],
  });
  const backendPP = await projectPosition(project.id, backend.id);
  const frontendPP = await projectPosition(project.id, frontend.id);
  return { leader, project, backendPP, frontendPP };
};

describe("GET /recruitments 공고 목록 조회", () => {
  describe("성공", () => {
    it("로그인하지 않아도 200이고 최신순(끌올 시각 내림차순)으로 요약을 응답한다. 마감된 공고도 포함한다", async () => {
      const a = await setupProject("a", "프로젝트A");
      const b = await setupProject("b", "프로젝트B");
      const older = await seedRecruitment(a.project.id, [{ projectPositionId: a.backendPP.id, count: 1 }], {
        title: "오래된 공고",
        bumpedAt: new Date("2026-01-01T00:00:00Z"),
        closedAt: new Date("2026-01-02T00:00:00Z"),
      });
      const newer = await seedRecruitment(
        b.project.id,
        [
          { projectPositionId: b.frontendPP.id, count: 2 },
          { projectPositionId: b.backendPP.id, count: 1 },
        ],
        { title: "새 공고", bumpedAt: new Date("2026-02-01T00:00:00Z") },
      );

      const res = await request(app).get(RECRUITMENTS);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        items: [
          {
            id: newer.id,
            title: "새 공고",
            viewCount: 0,
            bumpedAt: "2026-02-01T00:00:00.000Z",
            closedAt: null,
            selectionConfirmedAt: null,
            editedAt: null,
            createdAt: newer.createdAt.toISOString(),
            project: {
              id: b.project.id,
              name: "프로젝트B",
              duration: 3,
              meetingType: "OFFLINE",
              purpose: "CONTEST",
              leader: { id: b.leader.id, nickname: "b" },
            },
            positions: [
              { projectPositionId: b.frontendPP.id, name: "Frontend-b", count: 2 },
              { projectPositionId: b.backendPP.id, name: "백엔드-b", count: 1 },
            ],
          },
          expect.objectContaining({ id: older.id, title: "오래된 공고", closedAt: "2026-01-02T00:00:00.000Z" }),
        ],
        page: 1,
        pageSize: 20,
        total: 2,
      });
    });

    it("목록 조회는 조회 수를 올리지 않는다", async () => {
      const a = await setupProject();
      const recruitment = await seedRecruitment(a.project.id, [{ projectPositionId: a.backendPP.id, count: 1 }]);

      await request(app).get(RECRUITMENTS);

      expect((await prisma.recruitment.findUniqueOrThrow({ where: { id: recruitment.id } })).viewCount).toBe(0);
    });

    it("삭제된 공고와 삭제된 프로젝트의 공고는 빠진다", async () => {
      const a = await setupProject("a");
      await seedRecruitment(a.project.id, [{ projectPositionId: a.backendPP.id, count: 1 }], { deletedAt: new Date() });
      const leader = await seedUser("c");
      const gone = await position("디자이너");
      const deletedProject = await seedProject(leader.id, {
        positions: [{ position: gone, capacity: 1 }],
        deletedAt: new Date(),
      });
      const gonePP = await projectPosition(deletedProject.id, gone.id);
      await seedRecruitment(deletedProject.id, [{ projectPositionId: gonePP.id, count: 1 }]);

      const res = await request(app).get(RECRUITMENTS);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
    });

    it("projectId를 주면 그 프로젝트의 공고만 응답한다", async () => {
      const a = await setupProject("a");
      const b = await setupProject("b");
      const mine = await seedRecruitment(a.project.id, [{ projectPositionId: a.backendPP.id, count: 1 }]);
      await seedRecruitment(b.project.id, [{ projectPositionId: b.backendPP.id, count: 1 }]);

      const res = await request(app).get(RECRUITMENTS).query({ projectId: a.project.id });

      expect(res.status).toBe(200);
      expect(res.body.items.map((r: { id: string }) => r.id)).toEqual([mine.id]);
      expect(res.body.total).toBe(1);
    });

    it("한 페이지에 20개씩 나누어 응답한다", async () => {
      const a = await setupProject();
      // 마감된 공고는 한 프로젝트에 여러 개 둘 수 있다
      for (let i = 0; i < 25; i += 1) {
        await seedRecruitment(a.project.id, [{ projectPositionId: a.backendPP.id, count: 1 }], {
          title: `공고 ${i}`,
          bumpedAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
          closedAt: new Date(),
        });
      }

      const first = await request(app).get(RECRUITMENTS);
      const second = await request(app).get(RECRUITMENTS).query({ page: 2 });

      expect(first.body.items).toHaveLength(20);
      expect(first.body.items[0].title).toBe("공고 24");
      expect(second.body.items.map((r: { title: string }) => r.title)).toEqual([
        "공고 4",
        "공고 3",
        "공고 2",
        "공고 1",
        "공고 0",
      ]);
      expect(second.body).toMatchObject({ page: 2, pageSize: 20, total: 25 });
    });
  });

  describe("실패", () => {
    it.each([["0"], ["abc"], ["1.5"]])("page가 %s이면 400", async (page) => {
      const res = await request(app).get(RECRUITMENTS).query({ page });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid request");
    });

    it("projectId가 UUID가 아니면 400", async () => {
      const res = await request(app).get(RECRUITMENTS).query({ projectId: "not-uuid" });

      expect(res.status).toBe(400);
    });
  });
});
