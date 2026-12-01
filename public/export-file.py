"""Copy one account's container output into its persistent workspace."""
import base64
import contextlib
import errno
import hashlib
import json
import os
from pathlib import PurePosixPath
import re
import stat
import sys

LIMIT = 200 * 1024 * 1024


def directory(parent, name):
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)


def export_file(source, nonce):
    if not isinstance(source, str) or not source or len(source) > 8192 or any(ord(c) < 32 for c in source):
        raise ValueError('请输入有效的容器文件路径。')
    if not source.startswith('/'):
        source = '/workspace/' + source
    parts = PurePosixPath(source).parts
    if '..' in parts or len(parts) < 3 or parts[1] not in ('workspace', 'tmp'):
        raise ValueError('支持 /workspace 或 /tmp 内的文件，也可输入相对于工作区的路径。')
    with contextlib.ExitStack() as stack:
        def keep(fd):
            stack.callback(os.close, fd)
            return fd
        # Descriptor-based traversal prevents symlinks and path changes from
        # redirecting a copy outside these two account-local directories.
        parent = keep(directory(None, '/' + parts[1]))
        for part in parts[2:-1]:
            parent = keep(directory(parent, part))
        source_fd = keep(os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent))
        info = os.fstat(source_fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('请选择一个普通文件；文件夹请先在终端打包。')
        if info.st_size > LIMIT:
            raise ValueError('文件超过 200 MB，请使用命令行导出。')
        workspace = keep(directory(None, '/workspace'))
        try:
            os.mkdir('exports', mode=0o700, dir_fd=workspace)
        except FileExistsError:
            pass
        target = keep(directory(workspace, 'exports'))
        temporary = '.export-' + nonce + '.part'
        created = False
        try:
            output_fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                0o600, dir_fd=target)
            created = True
            digest = hashlib.sha256()
            size = 0
            with os.fdopen(output_fd, 'wb') as output:
                while True:
                    chunk = os.read(source_fd, 1024 * 1024)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > LIMIT:
                        raise ValueError('文件超过 200 MB，请使用命令行导出。')
                    output.write(chunk)
                    digest.update(chunk)
                output.flush()
                os.fsync(output.fileno())
            stem, extension = os.path.splitext(parts[-1])
            for index in range(100):
                candidate = parts[-1] if index == 0 else f'{stem}-{nonce[:8]}-{index}{extension}'
                try:
                    os.link(temporary, candidate, src_dir_fd=target, dst_dir_fd=target,
                            follow_symlinks=False)
                    return dict(ok=True, path='exports/' + candidate, size=size, sha256=digest.hexdigest())
                except FileExistsError:
                    continue
            raise ValueError('同名导出过多，请先整理 exports 文件夹。')
        finally:
            if created:
                os.unlink(temporary, dir_fd=target)


def main():
    payload = json.loads(base64.b64decode(sys.argv[1], validate=True))
    nonce = payload['nonce']
    if not isinstance(nonce, str) or not re.fullmatch(r'[0-9a-f-]{36}', nonce):
        raise ValueError('Invalid job identifier')
    try:
        result = export_file(payload.get('source'), nonce)
    except ValueError as error:
        result = dict(ok=False, error=str(error))
    except OSError as error:
        message = {
            errno.ENOENT: '文件不存在。临时文件可能已清理，请核对完整路径。',
            errno.ELOOP: '不支持通过符号链接导出，请使用文件的实际路径。',
            errno.ENOTDIR: '路径中包含非文件夹或符号链接，请使用实际路径。',
            errno.EACCES: '当前账号没有读取此文件或写入 exports 的权限。',
            errno.ENAMETOOLONG: '文件路径或名称过长。',
            errno.ENOSPC: '工作区空间不足，无法保存导出文件。',
        }.get(error.errno, '文件导出失败，请检查文件权限或在终端中复制。')
        result = dict(ok=False, error=message)
    encoded = base64.b64encode(json.dumps(result, ensure_ascii=False).encode()).decode()
    print(f'CW_EXPORT_{nonce}:{encoded}:CW_EXPORT_END', flush=True)


if __name__ == '__main__':
    main()
