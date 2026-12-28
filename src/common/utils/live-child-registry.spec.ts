import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendToLogFile } from '../logger/log-file-writer';
import { killLiveChildrenSync, trackLiveChild } from './live-child-registry';

jest.mock('../logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

const mockAppendToLogFile = jest.mocked(appendToLogFile);

const createMockChild = (pid?: number) =>
  Object.assign(new EventEmitter(), { pid, kill: jest.fn() }) as unknown as ChildProcess & { kill: jest.Mock };

describe('live child registry', () => {
  let mockProcessKill: jest.SpyInstance;

  beforeEach(() => {
    mockAppendToLogFile.mockClear();
    mockProcessKill = jest.spyOn(process, 'kill').mockImplementation(() => true);
  });

  afterEach(() => {
    killLiveChildrenSync();
    jest.restoreAllMocks();
  });

  it('SIGKILLs the process group of a tracked child', () => {
    const child = createMockChild(4321);
    trackLiveChild(child);

    killLiveChildrenSync();

    expect(mockProcessKill.mock.calls).toContainEqual([-4321, 'SIGKILL']);
    expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
  });

  it('stops tracking a child after close', () => {
    const child = createMockChild(4321);
    trackLiveChild(child);
    child.emit('close', 0, null);

    killLiveChildrenSync();

    expect(mockProcessKill).not.toHaveBeenCalled();
  });

  it('keeps tracking a child that exited until its stdio closes', () => {
    const child = createMockChild(4321);
    trackLiveChild(child);
    child.emit('exit', 0, null);

    killLiveChildrenSync();

    expect(mockProcessKill.mock.calls).toContainEqual([-4321, 'SIGKILL']);
    expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
  });

  it('logs each sent kill', () => {
    trackLiveChild(createMockChild(4321));

    killLiveChildrenSync();

    expect(mockAppendToLogFile.mock.calls).toEqual([['WARN', 'live-child.kill-sent pid=4321', 'live-child-registry']]);
  });

  it('stops tracking a child whose spawn failed', () => {
    const child = createMockChild();
    trackLiveChild(child);
    child.emit('error', new Error('spawn ENOENT'));

    killLiveChildrenSync();

    expect(child.kill.mock.calls).toEqual([]);
  });

  it('keeps tracking a spawned child after an error event', () => {
    const child = createMockChild(4321);
    trackLiveChild(child);
    child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));

    killLiveChildrenSync();

    expect(mockProcessKill.mock.calls).toContainEqual([-4321, 'SIGKILL']);
    expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
  });

  it('clears the registry after a kill', () => {
    trackLiveChild(createMockChild(4321));
    killLiveChildrenSync();
    mockProcessKill.mockClear();

    killLiveChildrenSync();

    expect(mockProcessKill).not.toHaveBeenCalled();
  });

  it('registers killLiveChildrenSync as an exit listener', () => {
    expect(process.listeners('exit')).toContain(killLiveChildrenSync);
  });
});
