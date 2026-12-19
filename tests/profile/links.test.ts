import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db.js";
import { loginAs, truncateAll } from "./helpers.js";

const ME = "/users/me";

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const storedLinks = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })).links;

describe("PATCH /users/me 프로필 링크: 지원서 포트폴리오 링크와 같은 규칙", () => {
  it("앞뒤 공백을 지워 저장하고, 500자 주소까지 허용한다", async () => {
    const { agent, user } = await loginAs("alice");
    const long = `https://example.com/${"a".repeat(500 - "https://example.com/".length)}`;

    const res = await agent.patch(ME).send({ links: ["  https://github.com/alice  ", long] });

    expect(res.status).toBe(200);
    expect(res.body.links).toEqual(["https://github.com/alice", long]);
    expect(await storedLinks(user.id)).toEqual(["https://github.com/alice", long]);
  });

  it.each([
    ["501자 주소", [`https://example.com/${"a".repeat(501 - "https://example.com/".length)}`]],
    ["같은 주소 두 번", ["https://github.com/alice", "https://github.com/alice"]],
    ["공백을 지우면 같은 주소", ["https://github.com/alice", " https://github.com/alice "]],
    ["도메인이 아닌 호스트", ["http://localhost:3000"]],
    ["ftp 주소", ["ftp://example.com"]],
    ["6개", Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`)],
  ])("%s이면 400이고 링크가 바뀌지 않는다", async (_name, links) => {
    const { agent, user } = await loginAs("alice");

    const res = await agent.patch(ME).send({ links });

    expect(res.status).toBe(400);
    expect(await storedLinks(user.id)).toEqual(["https://example.com/alice"]);
  });
});
