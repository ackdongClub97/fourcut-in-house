import type { Socket } from 'socket.io-client';
import { getIceServers } from './api';

/** 지금 접속해 있는 사람. callId는 페이지를 열 때마다 바뀌고, socketId는 다시 연결될 때마다 바뀐다. */
interface Peer {
  callId: string;
  slotNo: number;
  socketId: string;
  ready: boolean;
}

/** round는 몇 번째 연결 시도인지 나타낸다. 늦게 온 옛 응답을 거르는 데 쓴다. */
interface Signal {
  round: number;
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  /** 받는 쪽만 끊김을 알아챘을 때, 시작하는 쪽에 다시 연결해 달라고 한다. */
  restart?: boolean;
}

interface Options {
  socket: Socket;
  code: string;
  token: string;
  slotNo: number;
  /** 친구 화면을 넣을 곳 */
  tiles: HTMLElement;
  /** 브라우저가 소리를 막았거나(true) 다시 나온다(false). */
  onSoundBlocked: (blocked: boolean) => void;
  /** 같은 사람이 다른 창에서 통화를 열었다. 이 창의 통화는 끝난다. */
  onReplaced: () => void;
}

const HOST_SLOT = 1;
const LEAVE_WAIT_MS = 500;

/** 친구 한 명의 화면과 소리 */
class Tile {
  readonly element = document.createElement('figure');
  private readonly video = document.createElement('video');
  private readonly status = document.createElement('p');
  private readonly stream = new MediaStream();

  constructor(
    slotNo: number,
    private readonly onSoundBlocked: () => void,
  ) {
    const name = slotNo === HOST_SLOT ? '방장' : '친구';
    const caption = document.createElement('figcaption');
    caption.textContent = name;
    this.video.autoplay = true;
    this.video.playsInline = true;
    this.video.ariaLabel = `${name}의 화면`;
    this.video.srcObject = this.stream;
    this.element.style.order = `${slotNo}`;
    this.element.append(this.video, this.status, caption);
  }

  add(track: MediaStreamTrack) {
    this.stream.addTrack(track);
    // 빈 화면에 나중에 더한 영상을 Safari가 놓치지 않도록 다시 넣는다.
    this.video.srcObject = this.stream;
    void this.play();
  }

  /** 소리가 막히면 화면만이라도 보여 주고, 버튼을 눌러 소리를 켜게 한다. */
  async play() {
    try {
      this.video.muted = false;
      await this.video.play();
    } catch (error) {
      // 트랙이 더해져 다시 재생되는 중이면 AbortError가 난다. 막힌 것이 아니다.
      if (!(error instanceof DOMException) || error.name !== 'NotAllowedError')
        return;
      this.video.muted = true;
      this.onSoundBlocked();
      await this.video.play().catch(() => undefined);
    }
  }

  /** 안내가 있으면 화면을 가리고 보여 준다. */
  show(text: string) {
    this.status.textContent = text;
    this.status.hidden = !text;
  }

  remove() {
    this.video.srcObject = null;
    this.element.remove();
  }
}

/** 친구 한 명과의 직접 연결. 자리 번호가 작은 쪽이 연결을 시작한다. */
class Link {
  /** 마지막으로 연결을 시도할 때 두 사람의 socketId */
  session = '';
  private readonly pc: RTCPeerConnection;
  private round = 0;
  /** 연결 정보는 받은 순서대로 하나씩 처리한다. */
  private work: Promise<void> = Promise.resolve();

  constructor(
    public peer: Peer,
    private readonly starts: boolean,
    private stream: MediaStream | undefined,
    readonly tile: Tile,
    iceServers: RTCIceServer[],
    private readonly send: (signal: Signal) => void,
  ) {
    this.pc = new RTCPeerConnection({ iceServers });
    this.pc.ontrack = ({ track }) => tile.add(track);
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) send({ round: this.round, candidate: candidate.toJSON() });
    };
    this.pc.onconnectionstatechange = () => {
      this.render();
      if (this.pc.connectionState !== 'failed') return;
      if (starts) this.connect();
      else send({ round: this.round, restart: true });
    };
    if (starts) {
      // 카메라가 꺼져 있어도 자리를 먼저 만들어, 나중에 켤 때 다시 연결하지 않는다.
      this.pc.addTransceiver('audio', { direction: 'sendrecv' });
      this.pc.addTransceiver('video', { direction: 'sendrecv' });
      this.queue(() => this.attach());
    }
    this.render();
  }

  get connected() {
    return this.pc.connectionState === 'connected';
  }

  /** 연결하거나, 끊긴 연결을 잇는다. 상대가 시작하는 쪽이면 기다린다. */
  connect() {
    if (!this.starts) return;
    this.queue(async () => {
      this.round += 1;
      this.pc.restartIce();
      await this.pc.setLocalDescription();
      this.sendDescription();
    });
  }

  receive({ round, description, candidate, restart }: Signal) {
    // 이미 다시 시도했다면 round가 달라 무시된다.
    if (restart && round === this.round) this.connect();
    this.queue(async () => {
      if (description?.type === 'offer' && !this.starts) {
        this.round = round;
        await this.pc.setRemoteDescription(description);
        for (const transceiver of this.pc.getTransceivers()) {
          transceiver.direction = 'sendrecv';
        }
        await this.attach();
        await this.pc.setLocalDescription();
        this.sendDescription();
      } else if (round !== this.round) {
        return;
      } else if (description?.type === 'answer' && this.starts) {
        await this.pc.setRemoteDescription(description);
      } else if (candidate) {
        await this.pc.addIceCandidate(candidate);
      }
    });
  }

  setStream(stream: MediaStream | undefined) {
    this.stream = stream;
    this.queue(() => this.attach());
  }

  update(peer: Peer) {
    this.peer = peer;
    this.render();
  }

  close() {
    this.pc.onconnectionstatechange = null;
    this.pc.close();
    this.tile.remove();
  }

  private async attach() {
    for (const { sender, receiver } of this.pc.getTransceivers()) {
      const track = this.stream
        ?.getTracks()
        .find(({ kind }) => kind === receiver.track.kind);
      await sender.replaceTrack(track ?? null);
    }
  }

  private sendDescription() {
    const description = this.pc.localDescription?.toJSON() as
      RTCSessionDescriptionInit | undefined;
    if (description) this.send({ round: this.round, description });
  }

  private queue(job: () => Promise<void>) {
    this.work = this.work.then(job).catch((error: unknown) => {
      if (this.pc.signalingState !== 'closed') {
        console.warn('통화 연결 정보를 처리하지 못했습니다.', error);
      }
    });
  }

  private render() {
    const state = this.pc.connectionState;
    if (state === 'disconnected' || state === 'failed') {
      this.tile.show('연결이 끊겼어요');
    } else if (!this.connected) this.tile.show('연결하고 있어요');
    else this.tile.show(this.peer.ready ? '' : '통화가 꺼져 있어요');
  }
}

/**
 * 같은 방 친구들과의 통화. 화면 단계와 상관없이 방을 나갈 때까지 이어진다.
 * 영상과 소리는 서버를 거치지 않으므로, 서버 연결이 끊겨도 통화는 유지된다.
 */
export class Call {
  private readonly callId = crypto.randomUUID();
  private readonly links = new Map<string, Link>();
  private iceServers: RTCIceServer[] | undefined;
  private stream: MediaStream | undefined;
  private micOn = true;
  /** 서버가 내 통화를 알고 있는지. 그 전에 온 목록에는 새로고침 전의 내가 있을 수 있다. */
  private joined = false;
  private closed = false;

  constructor(private readonly options: Options) {
    const { socket } = options;
    socket.on('connect', this.onConnect);
    socket.on('call:peers', this.onPeers);
    socket.on('call:left', this.onLeft);
    socket.on('rtc:signal', this.onSignal);
  }

  /** 카메라를 켜거나 끌 때마다 부른다. 이미 맺은 연결은 그대로 쓴다. */
  setStream(stream: MediaStream | undefined) {
    this.stream = stream;
    this.applyMic();
    for (const link of this.links.values()) link.setStream(stream);
    this.announce();
  }

  setMic(on: boolean) {
    this.micOn = on;
    this.applyMic();
  }

  /** 막혔던 소리를 켠다. 버튼을 누른 순간에 불러야 한다. */
  enableSound() {
    this.resume();
  }

  /** 다른 앱에 다녀오면 휴대폰이 친구 화면을 멈춰 둔다. 다시 재생한다. */
  resume() {
    this.options.onSoundBlocked(false);
    for (const { tile } of this.links.values()) void tile.play();
  }

  /** 친구 화면에서 바로 사라지도록 알리고 끝낸다. 응답이 늦어도 나가는 것을 막지 않는다. */
  async leave() {
    const { socket } = this.options;
    if (!this.closed && socket.connected) {
      await socket
        .timeout(LEAVE_WAIT_MS)
        .emitWithAck('call:leave')
        .catch(() => undefined);
    }
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const { socket } = this.options;
    socket.off('connect', this.onConnect);
    socket.off('call:peers', this.onPeers);
    socket.off('call:left', this.onLeft);
    socket.off('rtc:signal', this.onSignal);
    for (const link of this.links.values()) link.close();
    this.links.clear();
    this.options.onSoundBlocked(false);
  }

  private readonly onConnect = async () => {
    const { socket, code, token } = this.options;
    const { id } = socket;
    while (!this.iceServers) {
      try {
        this.iceServers = (await getIceServers(code, token)).iceServers;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      // 기다리는 사이 다시 연결됐으면 새 연결에서 처리한다.
      if (this.closed || socket.id !== id) return;
    }
    this.announce();
  };

  private announce() {
    const { socket } = this.options;
    if (this.closed || !this.iceServers || !socket.connected) return;
    socket.emit('call:join', { callId: this.callId, ready: !!this.stream });
  }

  private readonly onPeers = (peers: Peer[]) => {
    const { slotNo, socket } = this.options;
    const me = peers.find((peer) => peer.slotNo === slotNo);
    if (me?.callId === this.callId) this.joined = true;
    else if (me && this.joined) {
      this.close();
      this.options.onReplaced();
      return;
    }
    if (!this.joined) return;

    for (const peer of peers) {
      if (peer.slotNo === slotNo) continue;
      let link = this.links.get(peer.callId);
      if (!link) {
        // 같은 친구가 새로고침했거나, 빈자리에 다른 친구가 들어왔다.
        for (const old of this.links.values()) {
          if (old.peer.slotNo === peer.slotNo) this.drop(old.peer.callId);
        }
        link = this.open(peer);
      }
      link.update(peer);
      // 서버와 다시 연결된 사람이 있으면 그사이 연결 정보를 놓쳤을 수 있다.
      const session = `${socket.id}/${peer.socketId}`;
      if (link.session !== session && !link.connected) link.connect();
      link.session = session;
    }
    // 목록에 없는 친구는 서버와만 끊긴 것일 수 있어 통화를 끊지 않는다.
  };

  private open(peer: Peer) {
    const { slotNo, socket, tiles, onSoundBlocked } = this.options;
    const tile = new Tile(peer.slotNo, () => onSoundBlocked(true));
    const link = new Link(
      peer,
      slotNo < peer.slotNo,
      this.stream,
      tile,
      this.iceServers ?? [],
      // 끊겨 있을 때 쌓아 두면 나중에 옛 정보가 가므로 보내지 않는다.
      (data) =>
        socket.connected &&
        socket.emit('rtc:signal', { to: peer.callId, data }),
    );
    this.links.set(peer.callId, link);
    tiles.append(tile.element);
    return link;
  }

  private drop(callId: string) {
    this.links.get(callId)?.close();
    this.links.delete(callId);
  }

  private readonly onLeft = (callId: string) => this.drop(callId);

  private readonly onSignal = ({
    from,
    data,
  }: {
    from: string;
    data: Signal;
  }) => this.links.get(from)?.receive(data);

  private applyMic() {
    for (const track of this.stream?.getAudioTracks() ?? []) {
      track.enabled = this.micOn;
    }
  }
}
