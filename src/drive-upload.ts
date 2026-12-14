export type FolderDraft = { id: string; name: string; parentId: string | null };
export type UploadSource = { file: File; parentId: string | null };
export type UploadBatch = { folders: FolderDraft[]; files: UploadSource[] };

export function selectedFiles(files: File[], destination: string | null): UploadBatch {
  const folders = new Map<string, FolderDraft>();
  const sources = files.map(file => {
    let parentId = destination;
    let path = '';
    for (const name of file.webkitRelativePath.split('/').slice(0, -1)) {
      path += '/' + name;
      let folder = folders.get(path);
      if (!folder) {
        folder = { id: crypto.randomUUID(), name, parentId };
        folders.set(path, folder);
      }
      parentId = folder.id;
    }
    return { file, parentId };
  });
  return { folders: [...folders.values()], files: sources };
}

async function* children(folder: FileSystemDirectoryEntry) {
  const reader = folder.createReader();
  for (;;) {
    const entries = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!entries.length) return;
    yield* entries;
  }
}

export async function droppedFiles(transfer: DataTransfer, destination: string | null): Promise<UploadBatch> {
  // Browsers expose drop items only during the event, so capture the handles before reading directories.
  const items = [...transfer.items].filter(item => item.kind === 'file').map(item => {
    const entry = item.webkitGetAsEntry?.();
    return { entry, file: entry?.isDirectory ? null : item.getAsFile() };
  });
  if (!items.some(item => item.entry?.isDirectory)) {
    const files = [...transfer.files];
    return selectedFiles(files.length ? files : items.flatMap(item => item.file ?? []), destination);
  }

  const batch: UploadBatch = { folders: [], files: [] };
  async function visit(entry: FileSystemEntry, parentId: string | null) {
    if (entry.isDirectory) {
      const folder = { id: crypto.randomUUID(), name: entry.name, parentId };
      batch.folders.push(folder);
      for await (const child of children(entry as FileSystemDirectoryEntry)) await visit(child, folder.id);
    } else if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      batch.files.push({ file, parentId });
    }
  }

  for (const { entry, file } of items) {
    if (entry?.isDirectory) await visit(entry, destination);
    else if (file) batch.files.push({ file, parentId: destination });
    else if (entry) await visit(entry, destination);
  }
  return batch;
}
