import { prisma } from "./db.js";
import { httpError } from "./errors.js";

export const PROFILE_REQUIRED = "프로필을 먼저 등록해 주세요";

/**
 * 프로필을 모두 채웠는지 확인한다. 닉네임·한 줄 소개·링크 1개 이상·관심 포지션 1개 이상·기술 스택 1개 이상이 모두 있어야 한다.
 * 프로젝트 만들기·공고 등록·공고 지원처럼 새로 시작하는 행동 전에 호출하며, 하나라도 비었으면 403
 */
export const assertProfileCompleted = async (userId: string) => {
  const user = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: { nickname: true, introduction: true, links: true, _count: { select: { positions: true, techStacks: true } } },
  });
  const completed =
    user !== null &&
    user.nickname !== "" &&
    user.introduction !== null &&
    user.links.length > 0 &&
    user._count.positions > 0 &&
    user._count.techStacks > 0;
  if (!completed) throw httpError(403, PROFILE_REQUIRED);
};
