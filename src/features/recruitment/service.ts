import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/db.js";
import { httpError } from "../../lib/errors.js";
import { byNameIgnoringCase } from "../../lib/sort.js";
import type { CreateRecruitmentInput } from "./dto/request.js";

const POSITION_NOT_IN_PROJECT = "프로젝트에 없는 포지션이 있습니다";

// 공고 상세에 담는 필드. 등록 응답과 상세 조회 응답이 같은 형태
const recruitmentDetailSelect = {
  id: true,
  title: true,
  description: true,
  viewCount: true,
  bumpedAt: true,
  closedAt: true,
  createdAt: true,
  updatedAt: true,
  project: {
    select: {
      id: true,
      name: true,
      description: true,
      duration: true,
      meetingType: true,
      purpose: true,
      leader: { select: { id: true, nickname: true } },
      techStacks: { select: { techStack: { select: { id: true, name: true } } } },
    },
  },
  positions: {
    select: {
      count: true,
      projectPosition: { select: { id: true, position: { select: { name: true } } } },
    },
  },
} satisfies Prisma.RecruitmentSelect;

// 기술 스택 연결을 펼치고, 모집 포지션을 { projectPositionId, name, count }로 바꾼 뒤 둘 다 대소문자 무시 이름 오름차순으로 정렬한다
const toRecruitmentDetail = ({
  project: { techStacks, ...project },
  positions,
  ...recruitment
}: Prisma.RecruitmentGetPayload<{ select: typeof recruitmentDetailSelect }>) => ({
  ...recruitment,
  project: {
    ...project,
    techStacks: techStacks.map((link) => link.techStack).sort(byNameIgnoringCase),
  },
  positions: positions
    .map(({ count, projectPosition }) => ({
      projectPositionId: projectPosition.id,
      name: projectPosition.position.name,
      count,
    }))
    .sort(byNameIgnoringCase),
});

/**
 * 팀장이 자기 프로젝트에 공고를 등록한다. 열린 공고가 있으면 마감한 뒤 새 공고를 저장하며, 둘은 하나의 트랜잭션이다.
 * 검사 순서: 프로젝트 존재(404) → 팀장 여부(403) → 포지션 소속·모집 인원 상한(400) → 동시 등록 충돌(409)
 */
export const createRecruitment = async (
  userId: string,
  { projectId, title, description, positions }: CreateRecruitmentInput,
) => {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { leaderId: true, deletedAt: true },
  });
  if (!project || project.deletedAt) throw httpError(404, "프로젝트를 찾을 수 없습니다");
  if (project.leaderId !== userId) throw httpError(403, "프로젝트 팀장만 공고를 등록할 수 있습니다");

  // 프로젝트 포지션별 정원과 현재 팀원 수(나가지 않은 팀원)
  const projectPositions = await prisma.projectPosition.findMany({
    where: { projectId },
    select: { id: true, capacity: true, _count: { select: { members: { where: { leftAt: null } } } } },
  });
  const remainingById = new Map(projectPositions.map((p) => [p.id, p.capacity - p._count.members]));

  if (positions.some((p) => !remainingById.has(p.projectPositionId))) {
    throw httpError(400, POSITION_NOT_IN_PROJECT);
  }
  // 모집 인원 상한: 정원 − 현재 팀원 수 (수락 대기 중인 합류 제안은 합류 제안 기능이 생긴 뒤에 반영)
  if (positions.some((p) => p.count > (remainingById.get(p.projectPositionId) ?? 0))) {
    throw httpError(400, "모집 인원이 남은 자리보다 많습니다");
  }

  try {
    const recruitment = await prisma.$transaction(async (tx) => {
      // 기존 열린 공고 마감. 없으면 0건
      await tx.recruitment.updateMany({
        where: { projectId, closedAt: null, deletedAt: null },
        data: { closedAt: new Date() },
      });
      return tx.recruitment.create({
        data: {
          projectId,
          title,
          description,
          positions: {
            create: positions.map(({ projectPositionId, count }) => ({ projectPositionId, count })),
          },
        },
        select: recruitmentDetailSelect,
      });
    });
    return toRecruitmentDetail(recruitment);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      // 같은 프로젝트에 동시에 등록되어 열린 공고 부분 유니크 위반
      if (err.code === "P2002") throw httpError(409, "다른 공고 등록과 충돌했습니다. 다시 시도해 주세요");
      // 확인 뒤 저장 전에 프로젝트 포지션이 삭제되면 외래 키 위반
      if (err.code === "P2003") throw httpError(400, POSITION_NOT_IN_PROJECT);
    }
    throw err;
  }
};

/**
 * 공고 상세를 조회하고 조회 수를 1 올린다(DB에서 바로 증가). 마감된 공고도 조회되며, 삭제된 공고·없는 공고는 404.
 * 조회 수만 바뀌므로 updatedAt은 그대로다
 */
export const getRecruitment = async (id: string) => {
  try {
    const recruitment = await prisma.recruitment.update({
      where: { id, deletedAt: null },
      data: { viewCount: { increment: 1 } },
      select: recruitmentDetailSelect,
    });
    return toRecruitmentDetail(recruitment);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      throw httpError(404, "공고를 찾을 수 없습니다");
    }
    throw err;
  }
};
