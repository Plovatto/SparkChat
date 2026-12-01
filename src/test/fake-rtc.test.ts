import { describe, expect, it, vi } from 'vitest';
import { FakeSocket } from './fake-call-socket';
import { FakeConnection } from './fake-rtc';

function track(kind: string) {
  return { kind };
}

describe('fake connection', () => {
  it('records transceivers with mids and simulcast encodings', () => {
    const pc = new FakeConnection();

    const t = pc.addTransceiver(track('video'), { direction: 'sendonly', sendEncodings: [{ rid: 'h' }, { rid: 'l' }] });

    expect(t.mid).toBe('0');
    expect(t.direction).toBe('sendonly');
    expect(t.sendEncodings).toEqual([{ rid: 'h' }, { rid: 'l' }]);
    expect(t.sender.getParameters().encodings.map((e) => e.rid)).toEqual(['h', 'l']);
    expect(pc.addTransceiver('audio').mid).toBe('1');
    expect(pc.getTransceivers().map((transceiver) => transceiver.direction)).toEqual(['sendonly', 'sendrecv']);
  });

  it('records parameter changes and keeps a settable transform', async () => {
    const { sender } = new FakeConnection().addTransceiver(track('video'), { sendEncodings: [{ rid: 'h' }] });
    const transform = { options: { mode: 'encrypt' } };

    await sender.setParameters({ encodings: [{ rid: 'h', active: false }] });
    sender.transform = transform;

    expect(sender.parameterCalls).toEqual([{ encodings: [{ rid: 'h', active: false }] }]);
    expect(sender.getParameters().encodings).toEqual([{ rid: 'h', active: false }]);
    expect(sender.transform).toBe(transform);
  });

  it('keeps every local description it sets', async () => {
    const pc = new FakeConnection();

    await pc.setLocalDescription();
    await pc.setRemoteDescription({ type: 'offer', sdp: 'v=0' });
    await pc.setLocalDescription();

    expect(pc.localDescriptions.map((description) => description.type)).toEqual(['offer', 'answer']);
    expect(pc.localDescriptions.at(-1)).toEqual(pc.localDescription);
  });

  it('fires a track with the receiver of the transceiver that owns the mid', () => {
    const pc = new FakeConnection();
    pc.addTransceiver('audio');
    const video = pc.addTransceiver('video');
    const incoming = track('video');
    const ontrack = vi.fn();
    pc.ontrack = ontrack;

    pc.fireTrack('1', incoming);

    expect(ontrack).toHaveBeenCalledWith({ track: incoming, receiver: video.receiver, transceiver: video, streams: [] });
    expect(() => pc.fireTrack('9', incoming)).toThrow('9');
  });

  it('announces connection state changes', () => {
    const pc = new FakeConnection();
    const states: string[] = [];
    pc.onconnectionstatechange = () => states.push(pc.connectionState);

    pc.setConnectionState('connected');
    pc.setConnectionState('failed');

    expect(states).toEqual(['connected', 'failed']);
  });
});

describe('fake call socket', () => {
  it('returns the payloads emitted for an event', () => {
    const socket = new FakeSocket();

    socket.emit('call:sync', { callId: 'a' });
    socket.emit('call:hangup', { callId: 'b' });

    expect(socket.emitted('call:sync')).toEqual([{ callId: 'a' }]);
    expect(socket.sent('call:hangup')).toEqual([{ callId: 'b' }]);
  });

  it('delivers server events to the subscribed handlers', () => {
    const socket = new FakeSocket();
    const handler = vi.fn();
    socket.on('call:ended', handler);

    socket.serverEmit('call:ended', { callId: 'a' });
    socket.off('call:ended', handler);
    socket.receive('call:ended', { callId: 'b' });

    expect(handler.mock.calls).toEqual([[{ callId: 'a' }]]);
  });

  it('toggles the connection and announces it', () => {
    const socket = new FakeSocket();
    const states: boolean[] = [];
    socket.on('connect', () => states.push(socket.connected));
    socket.on('disconnect', () => states.push(socket.connected));

    socket.reconnect();
    socket.disconnect();

    expect(states).toEqual([true, false]);
    expect(socket.connects).toBe(0);
  });
});
