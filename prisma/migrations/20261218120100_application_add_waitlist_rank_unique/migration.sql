-- CreateIndex
CREATE UNIQUE INDEX "applications_recruitment_id_project_position_id_waitlist_ra_key" ON "applications"("recruitment_id", "project_position_id", "waitlist_rank") WHERE ("status" = 'WAITLISTED');
