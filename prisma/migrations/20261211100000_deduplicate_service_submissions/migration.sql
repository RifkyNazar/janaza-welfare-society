-- AlterTable
ALTER TABLE `ServiceRequest` ADD COLUMN `submissionDigest` CHAR(64) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `ServiceRequest_submissionDigest_key` ON `ServiceRequest`(`submissionDigest`);
