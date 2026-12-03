import { Folder, Image as ImageIcon } from 'lucide-react';
import { mediaThumbUrl } from '../api/vaultClient';
import type { MediaItem } from '../types/vault';

interface AlbumsViewProps {
  albums: string[];
  items: MediaItem[];
  onOpenAlbum: (album: string) => void;
}

export function AlbumsView({ albums, items, onOpenAlbum }: AlbumsViewProps) {
  const activeItems = items.filter((i) => i.trashedAt === null);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white tracking-tight">Encrypted Albums</h2>
        <p className="text-sm text-zinc-400 mt-1">
          Curated collections stored in the encrypted vault index.
        </p>
      </div>

      {albums.length === 0 ? (
        <div className="rounded-2xl border border-[#27272A] bg-[#121216] p-12 text-center">
          <Folder className="w-9 h-9 text-zinc-500 mx-auto mb-3" />
          <p className="text-sm text-zinc-400">
            No albums created yet. Open any photo or video in the lightbox to assign or create an album.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {albums.map((album) => {
            const albumItems = activeItems.filter((i) => i.albums.includes(album));
            const cover = albumItems[0];
            return (
              <button
                key={album}
                type="button"
                onClick={() => onOpenAlbum(album)}
                className="group text-left rounded-2xl border border-[#27272A] bg-[#121216] overflow-hidden hover:border-zinc-600 transition-colors cursor-pointer"
              >
                <div className="relative aspect-[16/10] bg-[#09090B] overflow-hidden">
                  {cover ? (
                    <img
                      src={mediaThumbUrl(cover.dedupId)}
                      alt={album}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-zinc-600">
                      <ImageIcon className="w-8 h-8" />
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent" />
                  <div className="absolute bottom-3 left-4 right-4 flex items-end justify-between">
                    <div>
                      <h3 className="text-base font-semibold text-white">{album}</h3>
                      <p className="text-xs text-zinc-300 font-mono tabular-nums">
                        {albumItems.length} {albumItems.length === 1 ? 'item' : 'items'}
                      </p>
                    </div>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
