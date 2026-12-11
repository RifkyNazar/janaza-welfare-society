-- AlterTable
ALTER TABLE `StaffPushSubscription` ADD COLUMN `deviceDigest` CHAR(64) NULL;

-- CreateTable
CREATE TABLE `CustomerPushSubscription` (
    `id` VARCHAR(191) NOT NULL,
    `endpoint` VARCHAR(500) NOT NULL,
    `p256dh` VARCHAR(255) NOT NULL,
    `auth` VARCHAR(100) NOT NULL,
    `deviceDigest` CHAR(64) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `CustomerPushSubscription_endpoint_key`(`endpoint`),
    INDEX `CustomerPushSubscription_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PushDelivery` (
    `id` CHAR(36) NOT NULL,
    `event` ENUM('CUSTOMER_REQUEST', 'ADMIN_REQUEST', 'SUPERVISOR_REQUEST', 'EMPLOYEE_ASSIGNMENT') NOT NULL,
    `resourceId` INTEGER NOT NULL,
    `deviceId` VARCHAR(191) NOT NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `nextAttempt` DATETIME(3) NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,

    INDEX `PushDelivery_nextAttempt_idx`(`nextAttempt`),
    INDEX `PushDelivery_expiresAt_idx`(`expiresAt`),
    UNIQUE INDEX `PushDelivery_event_resourceId_deviceId_key`(`event`, `resourceId`, `deviceId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `StaffPushSubscription_deviceDigest_idx` ON `StaffPushSubscription`(`deviceDigest`);
