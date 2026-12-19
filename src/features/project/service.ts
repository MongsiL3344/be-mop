import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/db.js";
import { httpError } from "../../lib/errors.js";
import { broadcastChatMessage, createSystemMessage, removeFromChatRoom } from "../../lib/chat.js";
import { createNotification } from "../../lib/notification.js";
import { assertProfileCompleted } from "../../lib/profile.js";
import type { CreateProjectInput, RemoveMemberInput } from "./dto/request.js";

const TAG_NOT_FOUND = "존재하지 않는 기술 스택이나 포지션이 있습니다";

// 대소문자를 무시한 이름 오름차순. 그 외에는 문자 코드 순서(영문이 한글보다 앞)
const byNameIgnoringCase = (a: { name: string }, b: { name: string }) => {
  const x = a.name.toLowerCase();
  const y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
};

// 프로젝트 상세(FR-008)에 담는 필드
const projectDetailSelect = {
  id: true,
  name: true,
  description: true,
  duration: true,
  meetingType: true,
  purpose: true,
  leader: { select: { id: true, nickname: true } },
  techStacks: { select: { techStack: { select: { id: true, name: true } } } },
  positions: { select: { id: true, capacity: true, position: { select: { id: true, name: true } } } },
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ProjectSelect;

// 기술 스택 연결을 펼치고 기술 스택·포지션을 대소문자 무시 이름 오름차순으로 정렬한다
const toProjectDetail = ({
  techStacks,
  positions,
  ...project
}: Prisma.ProjectGetPayload<{ select: typeof projectDetailSelect }>) => ({
  ...project,
  techStacks: techStacks.map((link) => link.techStack).sort(byNameIgnoringCase),
  positions: positions.sort((a, b) => byNameIgnoringCase(a.position, b.position)),
});

/**
 * 프로젝트, 프로젝트 포지션(이름은 마스터 포지션에서 가져옴), 기술 스택 연결, 포지션 없는 팀장 기록을 한 번에 저장하고 상세(FR-008)를 돌려준다.
 * 없는 태그가 섞여 있으면(확인 뒤 동시에 삭제된 경우 포함) 400이며 아무것도 저장하지 않는다
 */
export const createProject = async (
  leaderId: string,
  { name, description, duration, meetingType, purpose, techStackIds, positions }: CreateProjectInput,
) => {
  // 프로필을 모두 채운 사용자만 프로젝트를 만들 수 있다(403)
  await assertProfileCompleted(leaderId);
  const techStackCount = await prisma.techStack.count({ where: { id: { in: techStackIds } } });
  if (techStackCount !== techStackIds.length) throw httpError(400, TAG_NOT_FOUND);

  const positionCount = await prisma.position.count({
    where: { id: { in: positions.map((p) => p.positionId) } },
  });
  if (positionCount !== positions.length) throw httpError(400, TAG_NOT_FOUND);

  try {
    const project = await prisma.project.create({
      data: {
        leaderId,
        name,
        description,
        duration,
        meetingType,
        purpose,
        techStacks: { create: techStackIds.map((techStackId) => ({ techStackId })) },
        positions: {
          create: positions.map(({ positionId, capacity }) => ({ positionId, capacity })),
        },
        members: { create: { userId: leaderId, role: "LEADER" } },
      },
      select: projectDetailSelect,
    });
    return toProjectDetail(project);
  } catch (err) {
    // 확인 뒤 저장 전에 고른 태그가 삭제되면 외래 키 위반
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2003") {
      throw httpError(400, TAG_NOT_FOUND);
    }
    throw err;
  }
};

/**
 * 프로젝트 상세(FR-008)를 돌려준다. 없으면 404, 조회한 사용자가 현재 팀원(팀장 포함, 탈퇴·제외 안 됨)이 아니면 403
 */
export const getProject = async (userId: string, projectId: string) => {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      ...projectDetailSelect,
      members: { where: { userId, leftAt: null }, select: { id: true } },
    },
  });
  if (!project) throw httpError(404, "프로젝트를 찾을 수 없습니다");

  const { members, ...detail } = project;
  if (members.length === 0) throw httpError(403, "프로젝트 팀원만 볼 수 있습니다");
  return toProjectDetail(detail);
};

/**
 * 내 현재 팀원 기록(팀장 포함, 탈퇴·제외 안 됨)이 있는 프로젝트를 생성 시각 내림차순으로,
 * 각 상세에 내 역할 myRole을 더해 돌려준다
 */
export const listMyProjects = async (userId: string) => {
  const projects = await prisma.project.findMany({
    where: { members: { some: { userId, leftAt: null } } },
    orderBy: { createdAt: "desc" },
    select: {
      ...projectDetailSelect,
      members: { where: { userId, leftAt: null }, select: { role: true } },
    },
  });
  return {
    items: projects.map(({ members, ...detail }) => ({
      ...toProjectDetail(detail),
      myRole: members[0]!.role, // ! 연산자 허용
    })),
  };
};

/**
 * 프로젝트의 현재 팀원(탈퇴·제외 안 됨) 목록을 팀장 먼저, 그다음 합류 순으로 돌려준다.
 * 없거나 삭제된 프로젝트면 404, 조회한 사용자가 현재 팀원(팀장 포함)이 아니면 403
 */
export const listProjectMembers = async (userId: string, projectId: string) => {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      deletedAt: true,
      members: {
        where: { leftAt: null },
        orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
        select: {
          userId: true,
          role: true,
          joinedAt: true,
          user: { select: { nickname: true, deletedAt: true } },
          projectPosition: { select: { id: true, position: { select: { name: true } } } },
        },
      },
    },
  });
  if (!project || project.deletedAt) throw httpError(404, "프로젝트를 찾을 수 없습니다");
  if (!project.members.some((m) => m.userId === userId)) throw httpError(403, "프로젝트 팀원만 볼 수 있습니다");

  const leaderFirst = [...project.members].sort((a, b) => Number(b.role === "LEADER") - Number(a.role === "LEADER"));
  return {
    items: leaderFirst.map(({ userId: id, role, joinedAt, user, projectPosition }) => ({
      id,
      nickname: user.nickname,
      deleted: user.deletedAt !== null,
      role,
      position: projectPosition ? { projectPositionId: projectPosition.id, name: projectPosition.position.name } : null,
      joinedAt,
    })),
  };
};

/**
 * 팀장이 현재 팀원을 추방한다. 팀원 기록에 나간 시각과 사유를 남기고(추방된 사람은 이 프로젝트에 다시 지원할 수 없다),
 * 팀 대화방에 퇴장 안내를 남긴 뒤 추방된 사람을 대화방에서 바로 빼고 알림을 보낸다. 알림 저장이 실패해도 추방은 성공으로 둔다.
 * 검사 순서: 프로젝트 존재(404, 삭제 포함) → 팀장 여부(403) → 대상이 팀장(400) → 대상이 현재 팀원(404)
 */
export const removeProjectMember = async (
  userId: string,
  projectId: string,
  targetUserId: string,
  { reason }: RemoveMemberInput,
) => {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { name: true, leaderId: true, deletedAt: true },
  });
  if (!project || project.deletedAt) throw httpError(404, "프로젝트를 찾을 수 없습니다");
  if (project.leaderId !== userId) throw httpError(403, "프로젝트 팀장만 팀원을 추방할 수 있습니다");
  if (targetUserId === project.leaderId) throw httpError(400, "팀장은 추방할 수 없습니다");

  // 현재 팀원 기록만 바꾼다. 동시에 두 번 추방하면 두 번째는 바꿀 기록이 없어 404.
  // 퇴장 안내(사유는 넣지 않음)도 같은 트랜잭션에서 남긴다
  const leaveMessage = await prisma.$transaction(async (tx) => {
    const { count } = await tx.projectMember.updateMany({
      where: { projectId, userId: targetUserId, role: "MEMBER", leftAt: null },
      data: { leftAt: new Date(), removalReason: reason },
    });
    if (count === 0) throw httpError(404, "현재 팀원이 아닙니다");
    const target = await tx.user.findUniqueOrThrow({ where: { id: targetUserId }, select: { nickname: true } });
    return createSystemMessage(tx, projectId, `${target.nickname}님이 팀에서 나갔어요`);
  });
  await removeFromChatRoom(projectId, targetUserId);
  if (leaveMessage) broadcastChatMessage(leaveMessage);

  try {
    await createNotification(targetUserId, `「${project.name}」 팀에서 추방되었어요.`);
  } catch (err) {
    console.error("추방 알림 저장 실패", err);
  }
};
