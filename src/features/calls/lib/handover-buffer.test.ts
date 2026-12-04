import { describe, expect, it, vi } from 'vitest';
import { bufferHandoverEvents } from './handover-buffer';

describe('bufferHandoverEvents', () => {
  it('replays the latest stream, screen, controls, connection and failure the handed session reported before anyone listened', () => {
    const buffer = bufferHandoverEvents();
    const firstStream = { id: 'first' } as MediaStream;
    const lastStream = { id: 'last' } as MediaStream;
    const screen = { id: 'screen' } as MediaStream;
    buffer.events.onRemoteStream(firstStream);
    buffer.events.onRemoteStream(lastStream);
    buffer.events.onRemoteScreen(screen);
    buffer.events.onControl({ t: 'screen', on: true, surface: 'monitor' });
    buffer.events.onControl({ t: 'caps', screen: true });
    buffer.events.onControl({ t: 'screen', on: false });
    buffer.events.onConnection('interrupted');
    buffer.events.onFatal('ice-failed');
    const target = { onRemoteStream: vi.fn(), onRemoteScreen: vi.fn(), onControl: vi.fn(), onConnection: vi.fn(), onFatal: vi.fn() };

    buffer.replay(target);

    expect(target.onRemoteStream.mock.calls).toEqual([[lastStream]]);
    expect(target.onRemoteScreen.mock.calls).toEqual([[screen]]);
    expect(target.onControl.mock.calls).toEqual([[{ t: 'caps', screen: true }], [{ t: 'screen', on: false }]]);
    expect(target.onConnection.mock.calls).toEqual([['interrupted']]);
    expect(target.onFatal.mock.calls).toEqual([['ice-failed']]);
  });

  it('replays nothing when the handed session stayed quiet', () => {
    const buffer = bufferHandoverEvents();
    const target = { onRemoteStream: vi.fn(), onRemoteScreen: vi.fn(), onControl: vi.fn(), onConnection: vi.fn(), onFatal: vi.fn() };

    buffer.replay(target);

    expect(target.onRemoteStream).not.toHaveBeenCalled();
    expect(target.onRemoteScreen).not.toHaveBeenCalled();
    expect(target.onControl).not.toHaveBeenCalled();
    expect(target.onConnection).not.toHaveBeenCalled();
    expect(target.onFatal).not.toHaveBeenCalled();
  });
});
