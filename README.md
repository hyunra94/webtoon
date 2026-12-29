# 웹툰 보관함 (화면)

https://hyunra.kr/webtoon/ — 직접 만든 웹툰을 모아 두고 보는 비공개 보관함.

- 이 저장소에는 화면만 있어요. 그림과 목록은 비밀번호로 들어가야 받을 수 있어요.
- 서버: `../apk-hub` 의 Worker (`webtoon.js`), 그림 저장: R2 버킷 `webtoon-hub`. 로그인은 앱 보관함과 같아요.
- 화면을 고쳤으면 커밋하고 push, 서버를 고쳤으면 `../apk-hub` 에서 `npx wrangler deploy`.
- 로컬에서 보기: `dev-server.js` 맨 위 설명.
