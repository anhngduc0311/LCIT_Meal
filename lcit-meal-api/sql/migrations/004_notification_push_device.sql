CREATE TABLE IF NOT EXISTS notification_push_device (
  push_token VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  session_hash VARCHAR(64) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_notification_push_device_user (user_id),
  FOREIGN KEY (user_id) REFERENCES `user`(id) ON DELETE CASCADE
);
