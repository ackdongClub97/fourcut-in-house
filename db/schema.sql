CREATE TABLE room (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  -- 대소문자를 구분해야 하므로 ascii_bin
  code VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  status ENUM('WAITING','SELECTING','SHOOTING','PAUSED','UPLOADING','PICKING','COMPOSING',
              'COMPLETED','CANCELLED','FAILED','EXPIRED') NOT NULL DEFAULT 'WAITING',
  frame_id INT NULL,
  joined_count INT NOT NULL,
  schedule_version INT NOT NULL DEFAULT 0,
  -- 첫 컷 시각. 나머지 7번은 20초씩 더한다.
  first_shot_at DATETIME(3) NULL,
  -- 촬영 중 방장의 연결이 끊긴 시각
  host_missing_since DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  expired_reason ENUM('NOT_STARTED','HOST_LEFT','RETENTION') NULL,
  -- 방장이 고른 컷, 필터, 배경
  pick JSON NULL,
  background_id VARCHAR(16) NULL,
  -- 고르기와 꾸미기를 마쳐야 하는 시각. 지나면 서버가 확정한다.
  pick_until DATETIME(3) NULL,
  -- 누군가 영상 저장을 처음 누른 시각. 이때부터 만든다.
  video_requested_at DATETIME(3) NULL,
  -- 영상을 만드는 중이면 locked_until이 미래다. 서버가 꺼지면 그 시각 뒤에 다시 만든다.
  video_attempts INT NOT NULL DEFAULT 0,
  video_locked_until DATETIME(3) NULL,
  video_id VARCHAR(16) NULL,
  files_deleted_at DATETIME(3) NULL,
  INDEX idx_room_expiry (expires_at)
);

CREATE TABLE participant (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  room_id BIGINT NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  slot_no INT NOT NULL,
  is_host BOOLEAN NOT NULL,
  -- 촬영을 시작한 뒤에 나간 시각
  left_at DATETIME(3) NULL,
  -- 찍은 사진을 모두 올린 시각
  uploaded_at DATETIME(3) NULL,
  -- 찍은 영상을 모두 올린 시각
  clips_at DATETIME(3) NULL,
  UNIQUE KEY uk_room_slot (room_id, slot_no),
  FOREIGN KEY (room_id) REFERENCES room (id) ON DELETE CASCADE
);

-- 기기가 실제로 찍은 시각. 기기 사이의 차이를 잰다.
CREATE TABLE shot (
  participant_id BIGINT NOT NULL,
  cut_no INT NOT NULL,
  captured_at DATETIME(3) NOT NULL,
  PRIMARY KEY (participant_id, cut_no),
  FOREIGN KEY (participant_id) REFERENCES participant (id) ON DELETE CASCADE
);

-- 서버에 올라온 사진
CREATE TABLE photo (
  participant_id BIGINT NOT NULL,
  cut_no INT NOT NULL,
  PRIMARY KEY (participant_id, cut_no),
  FOREIGN KEY (participant_id) REFERENCES participant (id) ON DELETE CASCADE
);

-- 서버에 올라온 영상
CREATE TABLE clip (
  participant_id BIGINT NOT NULL,
  cut_no INT NOT NULL,
  PRIMARY KEY (participant_id, cut_no),
  FOREIGN KEY (participant_id) REFERENCES participant (id) ON DELETE CASCADE
);
