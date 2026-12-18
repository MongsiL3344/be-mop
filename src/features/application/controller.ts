import { Router } from "express";
import { requireLogin } from "../../lib/auth.js";
import { applicationIdParamSchema, createApplicationSchema, listMyApplicationsQuerySchema } from "./dto/request.js";
import { createApplication, getApplication, listMyApplications } from "./service.js";

export const applicationRouter = Router();

applicationRouter.post("/", requireLogin, async (req, res) => {
  res.status(201).json(await createApplication(req.userId, createApplicationSchema.parse(req.body)));
});

// 로그인한 본인의 지원 내역
applicationRouter.get("/me", requireLogin, async (req, res) => {
  res.json(await listMyApplications(req.userId, listMyApplicationsQuerySchema.parse(req.query)));
});

// 지원서 상세: 팀장 또는 지원자 본인. "/me"보다 뒤에 등록한다
applicationRouter.get("/:id", requireLogin, async (req, res) => {
  const { id } = applicationIdParamSchema.parse(req.params);
  res.json(await getApplication(req.userId, id));
});
