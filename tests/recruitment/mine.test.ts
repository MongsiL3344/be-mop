import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";
import { RECRUITMENTS, loginAs, setupRecruitment, truncateAll } from "../application/helpers.js";

const MINE = `${RECRUITMENTS}/mine`;

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("GET /recruitments/mine 내 공고 기록", () => {
  it("내가 팀장인 프로젝트의 공고를 최신순으로, 모집 중·마감·취소됨 상태와 함께 응답한다", async () => {
    const { leaderAgent, project, backendPP, recruitmentId: first } = await setupRecruitment();
    const post = (title: string) =>
      leaderAgent.post(RECRUITMENTS).send({
        projectId: project.id,
        title,
        description: "본문",
        positions: [{ projectPositionId: backendPP.id, count: 1 }],
      });
    const second = (await post("둘째")).body.id; // 첫째는 마감
    await leaderAgent.delete(`${RECRUITMENTS}/${second}`); // 둘째는 취소
    const third = (await post("셋째")).body.id; // 모집 중

    const res = await leaderAgent.get(MINE);

    expect(res.status).toBe(200);
    expect(res.body.items.map((r: { id: string; status: string }) => [r.id, r.status])).toEqual([
      [third, "OPEN"],
      [second, "CANCELED"],
      [first, "CLOSED"],
    ]);
    expect(res.body.items[0]).toEqual({
      id: third,
      title: "셋째",
      createdAt: expect.any(String),
      closedAt: null,
      selectionConfirmedAt: null,
      deletedAt: null,
      project: { id: project.id, name: "MOP" },
      status: "OPEN",
    });
  });

  it("삭제된 프로젝트의 공고는 취소됨", async () => {
    const { leaderAgent, project } = await setupRecruitment();
    await prisma.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } });

    const res = await leaderAgent.get(MINE);

    expect(res.body.items[0].status).toBe("CANCELED");
  });

  it("다른 사람의 공고는 나오지 않는다", async () => {
    await setupRecruitment();
    const { agent } = await loginAs("other");

    const res = await agent.get(MINE);

    expect(res.body).toEqual({ items: [] });
  });

  it("로그인하지 않으면 401", async () => {
    expect((await request(app).get(MINE)).status).toBe(401);
  });
});
