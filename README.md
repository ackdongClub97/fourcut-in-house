# 원격 영상 네컷

```bash
npm install
cp .env.example .env          # 처음 한 번: 파일을 열어 DB 비밀번호를 직접 정해 적는다
docker compose up -d --wait   # MySQL (포트 3308)
npm run start:dev             # 서버 http://localhost:3000
npm run web                   # 화면 http://localhost:5173 (서버와 다른 터미널에서)
npm run test:e2e              # 테스트 (fourcut_test DB 사용)
```

컷 고르기, 필터, 사진 배경은 촬영 기능이 생기기 전까지 http://localhost:5173/preview.html 에서 확인한다 (개발용, 배포에는 빠짐).

## 방 만료 규칙

| 언제 | 결과 |
|---|---|
| 촬영을 시작하지 않고 만든 지 10분이 지남 | 만료 (`NOT_STARTED`) |
| 촬영이 끝난 뒤 방장이 나가기를 누름 | 바로 만료 (`HOST_LEFT`) |
| 그 밖의 방 | 24시간 뒤 만료 (`RETENTION`) |

초대 링크는 1회성이다. 방장이 프레임 선택 단계로 넘어가면 입장이 마감되고, 촬영이 끝나면 링크가 만료된다(410).
이미 참가한 사람은 방이 만료될 때까지 같은 링크로 돌아와 결과를 받을 수 있다.

촬영이 끝난 뒤 방장이 나가기를 누르면, 친구들도 결과를 받을 수 없다는 팝업을 먼저 띄운다.

규칙은 `src/room/room-expiry.service.ts`에 있다.
테이블(`db/schema.sql`)은 DB를 처음 만들 때만 적용된다.
