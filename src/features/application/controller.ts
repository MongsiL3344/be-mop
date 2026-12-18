import { Router } from "express";
import { requireLogin } from "../../lib/auth.js";
import { applicationIdParamSchema, createApplicationSchema, listMyApplicationsQuerySchema } from "./dto/request.js";
import { acceptOffer, createApplication, declineOffer, getApplication, listMyApplications } from "./service.js";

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

// 합격자 본인이 합류 제안을 수락한다(프로젝트 팀원이 된다)
applicationRouter.post("/:id/accept", requireLogin, async (req, res) => {
  const { id } = applicationIdParamSchema.parse(req.params);
  res.json(await acceptOffer(req.userId, id));
});

// 합격자 본인이 합류 제안을 거절한다(차례가 다음 예비 합격자에게 넘어간다)
applicationRouter.post("/:id/decline", requireLogin, async (req, res) => {
  const { id } = applicationIdParamSchema.parse(req.params);
  res.json(await declineOffer(req.userId, id));
});
