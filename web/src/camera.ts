/** 화면에 그대로 보여 줄 수 있는 안내를 담은 오류. */
export class CameraError extends Error {}

const DENIED = /iPhone|iPad/.test(navigator.userAgent)
  ? '카메라와 마이크가 꺼져 있어요.\n주소창의 메뉴에서 "웹사이트 설정"을 열고 카메라와 마이크를 허용한 뒤 다시 눌러 주세요.'
  : '카메라와 마이크가 꺼져 있어요.\n주소창 왼쪽의 아이콘을 눌러 카메라와 마이크를 허용한 뒤 다시 눌러 주세요.';

function explain(error: unknown): CameraError {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError') return new CameraError(DENIED);
  if (name === 'NotFoundError') {
    return new CameraError('카메라나 마이크를 찾지 못했어요.');
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return new CameraError(
      '다른 앱이 카메라나 마이크를 쓰고 있어요. 그 앱을 닫고 다시 눌러 주세요.',
    );
  }
  return new CameraError('카메라를 켜지 못했어요. 다시 눌러 주세요.');
}

/** 앞 카메라와 마이크를 켠다. 촬영이 끝난 뒤에는 마이크만 켠다. 실패하면 CameraError를 던진다. */
export async function openCamera(voiceOnly: boolean): Promise<MediaStream> {
  // HTTPS가 아니거나 카메라를 막아 둔 앱 안의 브라우저에는 mediaDevices가 없다.
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new CameraError(
      '이 브라우저에서는 카메라를 쓸 수 없어요.\n링크를 복사해 Safari나 Chrome에서 열어 주세요.',
    );
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: !voiceOnly && {
        facingMode: 'user',
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (error) {
    throw explain(error);
  }
}
