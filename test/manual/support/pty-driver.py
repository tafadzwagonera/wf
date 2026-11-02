import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

SETTLE_SECONDS = 0.4


def read_available(fd, buf, wait):
    ready, _, _ = select.select([fd], [], [], wait)
    if not ready:
        return False
    try:
        chunk = os.read(fd, 65536)
    except OSError:
        return False
    if not chunk:
        return False
    buf.extend(chunk)
    return True


def settle(fd, buf):
    while read_available(fd, buf, SETTLE_SECONDS):
        pass


def wait_for(fd, buf, needle, from_offset, deadline):
    encoded = needle.encode('utf-8')
    while time.time() < deadline:
        index = buf.find(encoded, from_offset)
        if index >= 0:
            return index + len(encoded)
        read_available(fd, buf, 0.1)
    return -1


def send(fd, text, per_byte_delay):
    for byte in text.encode('utf-8'):
        os.write(fd, bytes([byte]))
        if per_byte_delay:
            time.sleep(per_byte_delay)


def spawn(scenario):
    pid, fd = pty.fork()
    if pid == 0:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', scenario['rows'], scenario['cols'], 0, 0))
        os.chdir(scenario['cwd'])
        os.execvpe(scenario['argv'][0], scenario['argv'], scenario['env'])
    return pid, fd


def run_steps(fd, buf, scenario, deadline):
    marks = {}
    from_offset = 0
    for step in scenario['steps']:
        if step['waitFor']:
            matched = wait_for(fd, buf, step['waitFor'], from_offset, deadline)
            if matched < 0:
                return marks, 'timed out waiting for: ' + step['waitFor']
            from_offset = matched
        start = len(buf)
        send(fd, step['send'], step.get('perByteDelayMs', 0) / 1000)
        settle(fd, buf)
        marks[step['name']] = [start, len(buf)]
    return marks, None


def finish(pid, fd, buf, deadline):
    while time.time() < deadline:
        read_available(fd, buf, 0.1)
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            settle(fd, buf)
            return os.waitstatus_to_exitcode(status), False
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    return None, True


def main():
    with open(sys.argv[1]) as handle:
        scenario = json.load(handle)
    pid, fd = spawn(scenario)
    buf = bytearray()
    deadline = time.time() + scenario['timeoutSeconds']
    marks, failure = run_steps(fd, buf, scenario, deadline)
    exit_code, timed_out = finish(pid, fd, buf, deadline)
    with open(scenario['outputPath'], 'wb') as handle:
        handle.write(buf)
    result = {'exitCode': exit_code, 'timedOut': timed_out, 'failure': failure, 'marks': marks}
    with open(scenario['resultPath'], 'w') as handle:
        json.dump(result, handle)


main()
