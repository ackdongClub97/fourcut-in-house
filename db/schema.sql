CREATE TABLE room (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  -- 대소문자를 구분해야 하므로 ascii_bin
  code VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  status ENUM('WAITING','SELECTING','SHOOTING','PAUSED','UPLOADING','COMPOSING',
              'COMPLETED','CANCELLED','FAILED','EXPIRED') NOT NULL DEFAULT 'WAITING',
  frame_id INT NULL,
  joined_count INT NOT NULL,
  schedule_version INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  expired_reason ENUM('NOT_STARTED','HOST_LEFT','RETENTION') NULL,
  INDEX idx_room_expiry (expires_at)
);

CREATE TABLE participant (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  room_id BIGINT NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  slot_no INT NOT NULL,
  is_host BOOLEAN NOT NULL,
  UNIQUE KEY uk_room_slot (room_id, slot_no),
  FOREIGN KEY (room_id) REFERENCES room (id) ON DELETE CASCADE
);
