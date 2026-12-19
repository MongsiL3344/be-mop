import { Router } from "express";
import { requireLogin } from "../../lib/auth.js";
import { createProjectSchema, projectIdParamSchema, projectMemberParamSchema, removeMemberSchema } from "./dto/request.js";
import { createProject, getProject, listMyProjects, listProjectMembers, removeProjectMember } from "./service.js";

export const projectRouter = Router();

projectRouter.post("/", requireLogin, async (req, res) => {
  res.status(201).json(await createProject(req.userId, createProjectSchema.parse(req.body)));
});

projectRouter.get("/", requireLogin, async (req, res) => {
  res.json(await listMyProjects(req.userId));
});

projectRouter.get("/:id", requireLogin, async (req, res) => {
  const { id } = projectIdParamSchema.parse(req.params);
  res.json(await getProject(req.userId, id));
});

// 프로젝트 팀원 목록: 현재 팀원(팀장 포함)만 볼 수 있다
projectRouter.get("/:id/members", requireLogin, async (req, res) => {
  const { id } = projectIdParamSchema.parse(req.params);
  res.json(await listProjectMembers(req.userId, id));
});

// 팀원 추방: 팀장만, 사유 필수. 성공하면 204
projectRouter.post("/:id/members/:userId/remove", requireLogin, async (req, res) => {
  const { id, userId } = projectMemberParamSchema.parse(req.params);
  await removeProjectMember(req.userId, id, userId, removeMemberSchema.parse(req.body));
  res.status(204).end();
});
