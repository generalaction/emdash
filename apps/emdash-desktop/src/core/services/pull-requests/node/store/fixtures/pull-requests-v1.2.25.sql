-- The pull-requests.db schema of v1.2.25, for upgrade tests.
CREATE TABLE `pull_request_assignees` (
	`pull_request_url` text NOT NULL,
	`user_id` text NOT NULL,
	PRIMARY KEY(`pull_request_url`, `user_id`),
	FOREIGN KEY (`pull_request_url`) REFERENCES `pull_requests`(`url`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `pull_request_users`(`user_id`) ON UPDATE no action ON DELETE cascade
);
CREATE INDEX `idx_pull_request_assignees_pr_url` ON `pull_request_assignees` (`pull_request_url`);
CREATE INDEX `idx_pull_request_assignees_user_id` ON `pull_request_assignees` (`user_id`);
CREATE TABLE `pull_request_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`pull_request_url` text NOT NULL,
	`commit_sha` text NOT NULL,
	`name` text NOT NULL,
	`status` text NOT NULL,
	`conclusion` text,
	`details_url` text,
	`started_at` text,
	`completed_at` text,
	`workflow_name` text,
	`app_name` text,
	`app_logo_url` text,
	FOREIGN KEY (`pull_request_url`) REFERENCES `pull_requests`(`url`) ON UPDATE no action ON DELETE cascade
);
CREATE INDEX `idx_pull_request_checks_pr_url` ON `pull_request_checks` (`pull_request_url`);
CREATE TABLE `pull_request_comments` (
	`id` text PRIMARY KEY NOT NULL,
	`pull_request_url` text NOT NULL,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`url` text NOT NULL,
	`author_user_id` text,
	`path` text,
	`line` integer,
	`is_resolved` integer NOT NULL,
	`is_outdated` integer NOT NULL,
	`comment_created_at` text NOT NULL,
	`comment_updated_at` text NOT NULL,
	FOREIGN KEY (`pull_request_url`) REFERENCES `pull_requests`(`url`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`author_user_id`) REFERENCES `pull_request_users`(`user_id`) ON UPDATE no action ON DELETE set null
);
CREATE INDEX `idx_pull_request_comments_pr_url` ON `pull_request_comments` (`pull_request_url`);
CREATE TABLE `pull_request_comment_state` (
	`pull_request_url` text PRIMARY KEY NOT NULL,
	`etag` text,
	`last_fetched_at` integer NOT NULL,
	FOREIGN KEY (`pull_request_url`) REFERENCES `pull_requests`(`url`) ON UPDATE no action ON DELETE cascade
);
CREATE TABLE `pull_request_labels` (
	`pull_request_url` text NOT NULL,
	`name` text NOT NULL,
	`color` text,
	PRIMARY KEY(`pull_request_url`, `name`),
	FOREIGN KEY (`pull_request_url`) REFERENCES `pull_requests`(`url`) ON UPDATE no action ON DELETE cascade
);
CREATE INDEX `idx_pull_request_labels_name` ON `pull_request_labels` (`name`);
CREATE TABLE `pull_requests` (
	`url` text PRIMARY KEY NOT NULL,
	`provider` text DEFAULT 'github' NOT NULL,
	`repository_url` text NOT NULL,
	`base_ref_name` text NOT NULL,
	`base_ref_oid` text NOT NULL,
	`head_repository_url` text NOT NULL,
	`head_ref_name` text NOT NULL,
	`head_ref_oid` text NOT NULL,
	`identifier` text,
	`title` text NOT NULL,
	`description` text,
	`status` text DEFAULT 'open' NOT NULL,
	`is_draft` integer DEFAULT false NOT NULL,
	`author_user_id` text,
	`additions` integer,
	`deletions` integer,
	`changed_files` integer,
	`commit_count` integer,
	`mergeable_status` text,
	`merge_state_status` text,
	`review_decision` text,
	`check_summary` text,
	`metadata_fetched_at` integer,
	`checks_fetched_at` integer,
	`pull_request_created_at` text NOT NULL,
	`pull_request_updated_at` text NOT NULL,
	FOREIGN KEY (`author_user_id`) REFERENCES `pull_request_users`(`user_id`) ON UPDATE no action ON DELETE set null
);
CREATE INDEX `idx_pull_requests_repository_url` ON `pull_requests` (`repository_url`);
CREATE INDEX `idx_pull_requests_head_repository_url` ON `pull_requests` (`head_repository_url`);
CREATE INDEX `idx_pull_requests_head_ref_name` ON `pull_requests` (`head_ref_name`);
CREATE INDEX `idx_pull_requests_updated_at` ON `pull_requests` (`pull_request_updated_at`);
CREATE TABLE `pull_request_users` (
	`user_id` text PRIMARY KEY NOT NULL,
	`user_name` text NOT NULL,
	`display_name` text,
	`avatar_url` text,
	`url` text,
	`user_updated_at` text,
	`user_created_at` text
);
CREATE TABLE `registered_repositories` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_url` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
CREATE UNIQUE INDEX `idx_registered_repositories_url` ON `registered_repositories` (`repository_url`);
CREATE TABLE `sync_cursors` (
	`repository_id` text NOT NULL,
	`kind` text NOT NULL,
	`last_updated_at` text NOT NULL,
	`page_cursor` text,
	`done` integer NOT NULL,
	PRIMARY KEY(`repository_id`, `kind`),
	FOREIGN KEY (`repository_id`) REFERENCES `registered_repositories`(`id`) ON UPDATE no action ON DELETE cascade
);
PRAGMA user_version = 1182566423;
