import sys, json, argparse, platform, os

def get_mem():
    try:
        with open("/proc/self/status", "r") as f:
            lines = f.readlines()
            vm_rss = next((l.split(":")[1].strip() for l in lines if l.startswith("VmRSS")), None)
            vm_hwm = next((l.split(":")[1].strip() for l in lines if l.startswith("VmHWM")), None)
            return vm_rss, vm_hwm
    except OSError:
        return None, None

def ping():
    vm_rss, vm_hwm = get_mem()
    data = {
        "ok": True,
        "python_version": sys.version,
        "platform": platform.platform(),
        "pid": os.getpid(),
        "vm_rss_kb": vm_rss,
        "vm_hwm_kb": vm_hwm
    }
    print(json.dumps(data))

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["ping"], required=True)
    args = parser.parse_args()
    
    if not sys.stdin.isatty():
        try:
            input_data = sys.stdin.read()
            if input_data: json.loads(input_data)
        except (json.JSONDecodeError, OSError):
            pass
            
    if args.mode == "ping":
        ping()
