/**
 * Minimal WHEP client for MediaMTX, adapted from the official reader.js.
 * MediaMTX expects trickle ICE (PATCH) after the initial SDP exchange.
 */

interface ParsedOffer {
  iceUfrag: string;
  icePwd: string;
  medias: string[];
}

function unquoteCredential(value: string): string {
  return JSON.parse(`"${value}"`);
}

function linkToIceServers(linkHeader: string | null): RTCIceServer[] {
  if (!linkHeader) return [];
  return linkHeader.split(', ').flatMap((link) => {
    const match = link.match(
      /^<(.+?)>; rel="ice-server"(; username="(.*?)"; credential="(.*?)"; credential-type="password")?/i,
    );
    if (!match?.[1]) return [];
    const server: RTCIceServer = { urls: [match[1]] };
    if (match[3] !== undefined && match[4] !== undefined) {
      server.username = unquoteCredential(match[3]);
      server.credential = unquoteCredential(match[4]);
    }
    return [server];
  });
}

function parseOffer(sdp: string): ParsedOffer {
  const ret: ParsedOffer = { iceUfrag: '', icePwd: '', medias: [] };
  for (const line of sdp.split('\r\n')) {
    if (line.startsWith('m=')) {
      ret.medias.push(line.slice(2));
    } else if (ret.iceUfrag === '' && line.startsWith('a=ice-ufrag:')) {
      ret.iceUfrag = line.slice('a=ice-ufrag:'.length);
    } else if (ret.icePwd === '' && line.startsWith('a=ice-pwd:')) {
      ret.icePwd = line.slice('a=ice-pwd:'.length);
    }
  }
  return ret;
}

function generateSdpFragment(offer: ParsedOffer, candidates: RTCIceCandidate[]): string {
  const byMedia: Record<number, RTCIceCandidate[]> = {};
  for (const candidate of candidates) {
    const mid = candidate.sdpMLineIndex ?? 0;
    (byMedia[mid] ??= []).push(candidate);
  }

  let frag = `a=ice-ufrag:${offer.iceUfrag}\r\na=ice-pwd:${offer.icePwd}\r\n`;
  let mid = 0;
  for (const media of offer.medias) {
    const list = byMedia[mid];
    if (list) {
      frag += `m=${media}\r\na=mid:${mid}\r\n`;
      for (const c of list) frag += `a=${c.candidate}\r\n`;
    }
    mid++;
  }
  return frag;
}

export interface WhepConnectOptions {
  /** Called for each incoming media track (register before SDP answer is applied). */
  onTrack?: (evt: RTCTrackEvent) => void;
}

export interface WhepConnection {
  pc: RTCPeerConnection;
  sessionUrl: string;
  close: () => void;
}

/** Collect live video tracks already present on the PC (handles missed ontrack). */
export function getVideoTracks(pc: RTCPeerConnection): MediaStreamTrack[] {
  return pc.getReceivers()
    .map((r) => r.track)
    .filter((t): t is MediaStreamTrack => t !== null && t.kind === 'video');
}

/** Connect to a MediaMTX WHEP endpoint and return a recv-only PeerConnection. */
export async function connectWhep(whepUrl: string, options: WhepConnectOptions = {}): Promise<WhepConnection> {
  const iceServers = linkToIceServers(
    (await fetch(whepUrl, { method: 'OPTIONS' })).headers.get('Link'),
  );

  const pc = new RTCPeerConnection({ iceServers });
  // Video only — MediaMTX path is H.264 video; an audio transceiver can receive
  // a dummy track and confuse a <video> element (black screen with LIVE).
  pc.addTransceiver('video', { direction: 'recvonly' });

  if (options.onTrack) {
    pc.ontrack = options.onTrack;
  }

  let sessionUrl = '';
  let offerData: ParsedOffer | null = null;
  const queuedCandidates: RTCIceCandidate[] = [];

  const sendLocalCandidates = async (candidates: RTCIceCandidate[]) => {
    if (!offerData || !sessionUrl) return;
    const resp = await fetch(sessionUrl, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/trickle-ice-sdpfrag',
        'If-Match': '*',
      },
      body: generateSdpFragment(offerData, candidates),
    });
    if (resp.status === 404) throw new Error('WHEP stream not found');
    if (resp.status !== 204) throw new Error(`WHEP trickle ICE failed (${resp.status})`);
  };

  pc.onicecandidate = (evt) => {
    if (!evt.candidate) return;
    if (!sessionUrl) queuedCandidates.push(evt.candidate);
    else void sendLocalCandidates([evt.candidate]).catch(() => { /* surfaced via pc state */ });
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  if (!offer.sdp) throw new Error('Failed to create WHEP offer');

  offerData = parseOffer(offer.sdp);

  const resp = await fetch(whepUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/sdp' },
    body: offer.sdp,
  });

  if (resp.status === 404) throw new Error('WHEP stream not found — wait for the source to come online');
  if (resp.status !== 201) throw new Error(`WHEP server returned ${resp.status}`);

  const location = resp.headers.get('Location');
  if (!location) throw new Error('WHEP server did not return a session Location header');
  sessionUrl = new URL(location, whepUrl).toString();

  const answerSdp = await resp.text();
  await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

  if (queuedCandidates.length > 0) {
    await sendLocalCandidates(queuedCandidates);
  }

  return {
    pc,
    sessionUrl,
    close: () => {
      pc.close();
      void fetch(sessionUrl, { method: 'DELETE' }).catch(() => { /* ignore */ });
    },
  };
}
