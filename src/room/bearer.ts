/** "Authorization: Bearer 토큰"에서 토큰만 꺼낸다. 없으면 빈 값이고, 어떤 참가자와도 맞지 않는다. */
export const bearer = (header?: string) =>
  header?.replace(/^Bearer /i, '') ?? '';
