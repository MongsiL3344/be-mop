import { Router } from "express";
import { requireLogin } from "../../lib/auth.js";
import {
  createRecruitmentSchema,
  listRecruitmentsQuerySchema,
  recruitmentIdParamSchema,
  updateRecruitmentSchema,
} from "./dto/request.js";
import { confirmSelectionSchema } from "../application/dto/request.js";
import { confirmSelection, listRecruitmentApplications } from "../application/service.js";
import {
  createRecruitment,
  deleteRecruitment,
  getRecruitment,
  listMyRecruitments,
  listRecruitments,
  updateRecruitment,
} from "./service.js";

export const recruitmentRouter = Router();

recruitmentRouter.post("/", requireLogin, async (req, res) => {
  res.status(201).json(await createRecruitment(req.userId, createRecruitmentSchema.parse(req.body)));
});

// 비로그인 포함 누구나 조회. 최신순
recruitmentRouter.get("/", async (req, res) => {
  res.json(await listRecruitments(listRecruitmentsQuerySchema.parse(req.query)));
});

// 팀장 본인이 올린 공고 기록. "/:id"보다 먼저 등록해야 mine이 id로 읽히지 않는다
recruitmentRouter.get("/mine", requireLogin, async (req, res) => {
  res.json(await listMyRecruitments(req.userId));
});

// 팀장용 지원서 표
recruitmentRouter.get("/:id/applications", requireLogin, async (req, res) => {
  const { id } = recruitmentIdParamSchema.parse(req.params);
  res.json(await listRecruitmentApplications(req.userId, id));
});

// 팀장의 선발 확정: 합격자에게 합류 제안, 예비 번호 부여, 나머지 탈락
recruitmentRouter.post("/:id/selection", requireLogin, async (req, res) => {
  const { id } = recruitmentIdParamSchema.parse(req.params);
  res.json(await confirmSelection(req.userId, id, confirmSelectionSchema.parse(req.body)));
});

// 비로그인 포함 누구나 조회
recruitmentRouter.get("/:id", async (req, res) => {
  const { id } = recruitmentIdParamSchema.parse(req.params);
  res.json(await getRecruitment(id));
});

recruitmentRouter.patch("/:id", requireLogin, async (req, res) => {
  const { id } = recruitmentIdParamSchema.parse(req.params);
  res.json(await updateRecruitment(req.userId, id, updateRecruitmentSchema.parse(req.body)));
});

recruitmentRouter.delete("/:id", requireLogin, async (req, res) => {
  const { id } = recruitmentIdParamSchema.parse(req.params);
  await deleteRecruitment(req.userId, id);
  res.status(204).end();
});
