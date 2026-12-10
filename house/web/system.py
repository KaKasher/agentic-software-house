import csv
import os
from pathlib import Path
import subprocess


def _read_proc(name: str) -> str:
    try:
        return (Path('/proc') / name).read_text(encoding='ascii')
    except (OSError, UnicodeError):
        return ''


def _cpu_counters() -> dict | None:
    fields = _read_proc('stat').partition('\n')[0].split()
    if len(fields) < 6 or fields[0] != 'cpu':
        return None
    try:
        ticks = [int(value) for value in fields[1:9]]
    except ValueError:
        return None
    # Guest time is already counted in user and nice. Treat I/O wait as idle.
    idle = ticks[3] + ticks[4]
    return {'busy_ticks': sum(ticks) - idle, 'total_ticks': sum(ticks), 'logical_cores': os.cpu_count()}


def _memory_usage() -> tuple[dict | None, dict | None]:
    values = {}
    for line in _read_proc('meminfo').splitlines():
        key, _, value = line.partition(':')
        if key in ('MemTotal', 'MemAvailable', 'SwapTotal', 'SwapFree'):
            amount = value.strip().removesuffix(' kB')
            if amount.isdecimal():
                values[key] = int(amount) * 1024

    def usage(total_key: str, available_key: str) -> dict | None:
        total, available = values.get(total_key, 0), values.get(available_key)
        if total <= 0 or available is None or available > total:
            return None
        return {'used_bytes': total - available, 'total_bytes': total}

    return usage('MemTotal', 'MemAvailable'), usage('SwapTotal', 'SwapFree')


def _read_gpus() -> tuple[list[dict], str | None]:
    try:
        sample = subprocess.run(
            ['nvidia-smi', '--query-gpu=index,name,memory.used,memory.total,utilization.gpu',
             '--format=csv,noheader,nounits'],
            capture_output=True, text=True, timeout=1.5, check=True,
        )
    except FileNotFoundError:
        return [], 'nvidia-smi is missing from the Studio server’s PATH.'
    except subprocess.TimeoutExpired:
        return [], 'nvidia-smi timed out while reading the GPUs.'
    except subprocess.CalledProcessError as error:
        output = (error.stderr or error.stdout or '').strip().splitlines()
        return [], output[0][:180] if output else 'nvidia-smi could not read the GPUs.'
    except OSError:
        return [], 'The Studio server could not run nvidia-smi.'

    gpus = []
    for row in csv.reader(sample.stdout.splitlines(), skipinitialspace=True):
        if len(row) != 5 or not row[0].strip().isdecimal():
            continue
        index, name, used, total, utilization = (value.strip() for value in row)
        memory = None
        if used.isdecimal() and total.isdecimal() and 0 <= int(used) <= int(total) and int(total) > 0:
            memory = {'used_bytes': int(used) * 1024**2, 'total_bytes': int(total) * 1024**2}
        percent = int(utilization) if utilization.isdecimal() and int(utilization) <= 100 else None
        gpus.append({'index': int(index), 'name': name, 'vram': memory, 'utilization_percent': percent})

    return gpus, None if gpus else 'nvidia-smi reported no NVIDIA GPUs.'


def read_system_metrics() -> dict:
    cpu = _cpu_counters()
    ram, swap = _memory_usage()
    gpus, gpu_error = _read_gpus()
    return {'cpu': cpu, 'ram': ram, 'swap': swap, 'gpus': gpus, 'gpu_error': gpu_error}
