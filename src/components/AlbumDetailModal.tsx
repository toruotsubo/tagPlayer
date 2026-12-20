import React, { useState, useMemo, useEffect } from "react";
import {
  Disc3,
  X,
  Tag,
  Plus,
  Play,
  ListPlus,
  Volume2,
  Trash2,
  CheckSquare,
  Square,
  MinusSquare,
  Check,
  Star,
  Image,
  RotateCcw,
  RefreshCw,
  Loader2,
  Pencil,
} from "lucide-react";
import { Album, ReloadAlbumResult, TagCategory, TagItem, Track, TrackWithAlbum, categoryDotClasses } from "../types/music";
import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { getAlbumDisplayTags, tagCategories, tagColorClasses } from "./AlbumGrid";
import { useTranslation } from "../i18n";

interface AlbumDetailModalProps {
  album: Album | null;
  initialEditingTrackId?: number | null;
  availableTags: TagItem[];
  queue?: TrackWithAlbum[];
  currentPlayingTrackId?: number | null;
  isPlaying?: boolean;
  onClose: () => void;
  onSelectTrack?: (track: Track, album: Album) => void;
  onPlayTrack?: (track: Track, album: Album) => void;
  onQueueTrack?: (track: Track, album: Album) => void;
  onPlayAlbum?: (album: Album, tracks: Track[]) => void;
  onQueueAlbum?: (album: Album, tracks: Track[]) => void;
  onDeleteAlbum?: (albumId: number) => Promise<void>;
  onAlbumUpdated?: (album: Album, toastMsg?: string) => void;
  onAlbumMetadataReloaded?: (album: Album, tracks: Track[], toastMsg?: string) => void;
  onTagsChanged?: () => void;
  ignoreLeadingThe?: boolean;
}

export const AlbumDetailModal: React.FC<AlbumDetailModalProps> = ({
  album,
  initialEditingTrackId,
  availableTags,
  queue = [],
  currentPlayingTrackId,
  isPlaying = false,
  onClose,
  onSelectTrack,
  onPlayTrack,
  onQueueTrack,
  onPlayAlbum,
  onQueueAlbum,
  onDeleteAlbum,
  onAlbumUpdated,
  onAlbumMetadataReloaded,
  onTagsChanged,
  ignoreLeadingThe = false,
}) => {
  const { t } = useTranslation();
  const queuedTrackIds = useMemo(() => new Set(queue.map((t) => t.id)), [queue]);

  const [activeAlbum, setActiveAlbum] = useState<Album | null>(album);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [loadingTracks, setLoadingTracks] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isReloadingMetadata, setIsReloadingMetadata] = useState(false);
  const [isUpdatingCover, setIsUpdatingCover] = useState(false);
  const [coverCacheBuster, setCoverCacheBuster] = useState<number>(Date.now());

  // Track selection state for batch tag editing
  const [selectedTrackIds, setSelectedTrackIds] = useState<Set<number>>(new Set());
  const [lastSelectedTrackIndex, setLastSelectedTrackIndex] = useState<number | null>(null);

  // Batch Track Tag Edit state
  const [batchTrackTag, setBatchTrackTag] = useState("");
  const [batchTrackTagCategory, setBatchTrackTagCategory] = useState<TagCategory>("other");

  // Album Title Edit state
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [editingTitle, setEditingTitle] = useState("");

  // Album Tag Edit state
  const [isAddingAlbumTag, setIsAddingAlbumTag] = useState(false);
  const [newAlbumTag, setNewAlbumTag] = useState("");
  const [newAlbumTagCategory, setNewAlbumTagCategory] = useState<TagCategory>("other");

  // Load tracks when album or initialEditingTrackId changes
  useEffect(() => {
    setActiveAlbum(album);
    setCoverCacheBuster(Date.now());
    setBatchTrackTag("");
    setIsAddingAlbumTag(false);
    setIsEditingTitle(false);
    setEditingTitle(album?.title ?? "");

    if (!album) {
      setTracks([]);
      setSelectedTrackIds(new Set());
      setLastSelectedTrackIndex(null);
      return;
    }

    if (initialEditingTrackId) {
      setSelectedTrackIds(new Set([initialEditingTrackId]));
    } else {
      setSelectedTrackIds(new Set());
      setLastSelectedTrackIndex(null);
    }

    let isMounted = true;
    setLoadingTracks(true);
    invoke<Track[]>("get_album_tracks", { albumId: album.id })
      .then((result) => {
        if (!isMounted) return;
        setTracks(result);
        if (initialEditingTrackId) {
          setSelectedTrackIds(new Set([initialEditingTrackId]));
          const idx = result.findIndex((t) => t.id === initialEditingTrackId);
          if (idx !== -1) {
            setLastSelectedTrackIndex(idx);
          }
          setTimeout(() => {
            const el = document.getElementById(`modal-track-${initialEditingTrackId}`);
            if (el) {
              el.scrollIntoView({ behavior: "smooth", block: "center" });
            }
          }, 120);
        }
      })
      .catch((e) => {
        console.error("Failed to load tracks", e);
        if (isMounted) setTracks([]);
      })
      .finally(() => {
        if (isMounted) setLoadingTracks(false);
      });

    return () => {
      isMounted = false;
    };
  }, [album?.id, initialEditingTrackId]);

  const handleAddAlbumTag = async (tagName: string, category = newAlbumTagCategory) => {
    const validTags = tagName
      .split(";")
      .map((t) => t.trim())
      .filter(Boolean);
    if (!activeAlbum || validTags.length === 0) return;
    try {
      const updatedAlbum = await invoke<Album>("add_album_tag", {
        albumId: activeAlbum.id,
        tagName: validTags.join(";"),
        category,
      });
      setActiveAlbum(updatedAlbum);
      setNewAlbumTag("");
      setIsAddingAlbumTag(false);
      onTagsChanged?.();
    } catch (err) {
      console.error("Add album tag error", err);
    }
  };

  const handleTogglePrimaryTag = async (
    tagName: string,
    isCurrentPrimary: boolean
  ) => {
    if (!activeAlbum) return;
    try {
      const updatedAlbum = await invoke<Album>("set_album_primary_tag", {
        albumId: activeAlbum.id,
        tagName,
        isPrimary: !isCurrentPrimary,
      });
      setActiveAlbum(updatedAlbum);
      onTagsChanged?.();
    } catch (err) {
      console.error("Toggle primary tag error", err);
    }
  };

  const handleRemoveAlbumTag = async (tagName: string) => {
    if (!activeAlbum) return;

    const isArtistTag =
      tagName.trim().toLowerCase() === activeAlbum.artist.trim().toLowerCase();
    const isGenreTag =
      Boolean(activeAlbum.genre?.trim()) &&
      tagName.trim().toLowerCase() === activeAlbum.genre!.trim().toLowerCase();
    const isReleaseYearTag =
      Boolean(activeAlbum.release_year && activeAlbum.release_year > 0) &&
      tagName.trim().toLowerCase() === String(activeAlbum.release_year).toLowerCase();

    if (isArtistTag || isGenreTag || isReleaseYearTag) {
      const tagTypeLabel = isArtistTag
        ? t.categories.artist
        : isGenreTag
          ? t.categories.genre
          : t.categories.release_year;
      const confirmed = window.confirm(
        t.albumDetailModal.deleteAutoTagConfirm(tagName, tagTypeLabel)
      );
      if (!confirmed) return;
    }

    try {
      const updatedAlbum = await invoke<Album>("remove_album_tag", {
        albumId: activeAlbum.id,
        tagName,
      });
      setActiveAlbum(updatedAlbum);
      onTagsChanged?.();
    } catch (err) {
      console.error("Remove album tag error", err);
    }
  };

  // ソート済みトラックリスト
  const sortedTracks = useMemo(() => {
    return [...tracks].sort((a, b) => {
      const discA = a.disc_number ?? 1;
      const discB = b.disc_number ?? 1;
      if (discA !== discB) return discA - discB;
      const trackA = a.track_number ?? 9999;
      const trackB = b.track_number ?? 9999;
      if (trackA !== trackB) return trackA - trackB;
      return a.title.localeCompare(b.title);
    });
  }, [tracks]);

  // ディスク一覧（複数CD判定用）
  const uniqueDiscs = useMemo(
    () => Array.from(new Set(sortedTracks.map((t) => t.disc_number ?? 1))),
    [sortedTracks]
  );
  const hasMultipleDiscs = uniqueDiscs.length > 1;

  // 全曲選択 / 全解除トグル
  const handleToggleSelectAll = () => {
    if (selectedTrackIds.size === sortedTracks.length && sortedTracks.length > 0) {
      setSelectedTrackIds(new Set());
      setLastSelectedTrackIndex(null);
    } else {
      setSelectedTrackIds(new Set(sortedTracks.map((t) => t.id)));
      setLastSelectedTrackIndex(0);
    }
  };

  // 指定ディスクの全曲選択 / 選択解除トグル
  const handleToggleSelectDisc = (discNumber: number) => {
    const discTracks = sortedTracks.filter((t) => (t.disc_number ?? 1) === discNumber);
    if (discTracks.length === 0) return;

    const allDiscSelected = discTracks.every((t) => selectedTrackIds.has(t.id));
    const newSelected = new Set(selectedTrackIds);

    if (allDiscSelected) {
      for (const t of discTracks) {
        newSelected.delete(t.id);
      }
      if (newSelected.size === 0) {
        setLastSelectedTrackIndex(null);
      }
    } else {
      for (const t of discTracks) {
        newSelected.add(t.id);
      }
      const firstIdx = sortedTracks.findIndex((t) => (t.disc_number ?? 1) === discNumber);
      if (firstIdx !== -1) {
        setLastSelectedTrackIndex(firstIdx);
      }
    }

    setSelectedTrackIds(newSelected);
  };

  // トラック選択トグル（Shift+クリックで範囲選択対応）
  const handleToggleTrackSelect = (
    trackId: number,
    index: number,
    event: React.MouseEvent
  ) => {
    event.stopPropagation();
    const newSelected = new Set(selectedTrackIds);

    const anchorIndex =
      lastSelectedTrackIndex !== null
        ? lastSelectedTrackIndex
        : sortedTracks.findIndex((t) => selectedTrackIds.has(t.id));

    if (event.shiftKey && anchorIndex !== -1) {
      const start = Math.min(anchorIndex, index);
      const end = Math.max(anchorIndex, index);

      for (let i = start; i <= end; i++) {
        const id = sortedTracks[i]?.id;
        if (id !== undefined) {
          newSelected.add(id);
        }
      }
      setLastSelectedTrackIndex(index);
    } else {
      if (newSelected.has(trackId)) {
        newSelected.delete(trackId);
      } else {
        newSelected.add(trackId);
      }
      setLastSelectedTrackIndex(index);
    }

    setSelectedTrackIds(newSelected);
  };

  // 複数曲へのタグ一括追加
  const handleBatchAddTrackTag = async (
    tagName: string,
    category = batchTrackTagCategory
  ) => {
    const validTags = tagName
      .split(";")
      .map((t) => t.trim())
      .filter(Boolean);
    if (selectedTrackIds.size === 0 || validTags.length === 0 || !activeAlbum) return;
    try {
      await invoke("add_tracks_tag", {
        trackIds: Array.from(selectedTrackIds),
        tagName: validTags.join(";"),
        category,
      });
      const updatedTracks = await invoke<Track[]>("get_album_tracks", {
        albumId: activeAlbum.id,
      });
      setTracks(updatedTracks);
      setBatchTrackTag("");
      onTagsChanged?.();
    } catch (err) {
      console.error("Batch add track tag error", err);
    }
  };

  // 複数曲からのタグ一括削除
  const handleBatchRemoveTrackTag = async (tagName: string) => {
    if (selectedTrackIds.size === 0 || !activeAlbum) return;
    try {
      await invoke("remove_tracks_tag", {
        trackIds: Array.from(selectedTrackIds),
        tagName,
      });
      const updatedTracks = await invoke<Track[]>("get_album_tracks", {
        albumId: activeAlbum.id,
      });
      setTracks(updatedTracks);
      onTagsChanged?.();
    } catch (err) {
      console.error("Batch remove track tag error", err);
    }
  };

  // 選択された曲に含まれるタグの集計
  const selectedTrackTagsSummary = useMemo(() => {
    if (selectedTrackIds.size === 0) return [];
    const countMap = new Map<string, number>();
    const selected = sortedTracks.filter((t) => selectedTrackIds.has(t.id));
    for (const t of selected) {
      for (const tag of t.tags) {
        countMap.set(tag, (countMap.get(tag) || 0) + 1);
      }
    }
    return Array.from(countMap.entries())
      .map(([name, count]) => ({
        name,
        count,
        isAll: count === selectedTrackIds.size,
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [sortedTracks, selectedTrackIds]);

  // 一括タグ追加用サジェスト候補
  const batchTagSuggestions = useMemo(() => {
    if (selectedTrackIds.size === 0) return [];
    const segments = batchTrackTag.split(";");
    const query = (segments[segments.length - 1] ?? "").trim().toLowerCase();
    if (!query) return [];

    const allSelectedHaveTag = new Set(
      selectedTrackTagsSummary.filter((t) => t.isAll).map((t) => t.name.toLowerCase())
    );
    const earlierSegments = new Set(
      segments
        .slice(0, -1)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );

    const candidates = availableTags.filter(
        (t) =>
!allSelectedHaveTag.has(t.name.toLowerCase()) &&
  !earlierSegments.has(t.name.toLowerCase())
    );

return candidates
  .filter((t) => t.name.toLowerCase().startsWith(query))
  .slice(0, 6);
  }, [availableTags, batchTrackTag, selectedTrackTagsSummary, selectedTrackIds.size]);

// アルバムタグサジェスト候補
const albumTagSuggestions = useMemo(() => {
  if (!activeAlbum) return [];
  const segments = newAlbumTag.split(";");
  const query = (segments[segments.length - 1] ?? "").trim().toLowerCase();
  if (!query) return [];

  const currentTags = new Set(activeAlbum.tags.map((t) => t.toLowerCase()));
  const earlierSegments = new Set(
    segments
      .slice(0, -1)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );

  const candidates = availableTags.filter(
      (t) =>
!currentTags.has(t.name.toLowerCase()) &&
  !earlierSegments.has(t.name.toLowerCase())
    );

return candidates
  .filter((t) => t.name.toLowerCase().startsWith(query))
  .slice(0, 6);
  }, [activeAlbum, availableTags, newAlbumTag]);

const getTagCategory = (tagName: string): TagCategory => {
  if (
    activeAlbum?.artist &&
    tagName.trim().toLowerCase() === activeAlbum.artist.trim().toLowerCase()
  ) {
    return "artist";
  }
  return (
    availableTags.find((tag) => tag.name.toLowerCase() === tagName.toLowerCase())
      ?.category ?? "other"
  );
};

const formatDuration = (secs: number) => {
  const mins = Math.floor(secs / 60);
  const remaining = secs % 60;
  return `${mins}:${remaining.toString().padStart(2, "0")}`;
};

const handleDeleteAlbum = async () => {
  if (!activeAlbum || !onDeleteAlbum) return;
  const confirmed = window.confirm(
    t.albumDetailModal.deleteAlbumConfirm(activeAlbum.title)
  );
  if (!confirmed) return;
  try {
    setIsDeleting(true);
    await onDeleteAlbum(activeAlbum.id);
    onClose();
  } catch (err) {
    console.error("Delete album error", err);
  } finally {
    setIsDeleting(false);
  }
};

const handleReloadMetadata = async () => {
  if (!activeAlbum || isReloadingMetadata || isDeleting) return;
  const confirmed = window.confirm(
    t.albumDetailModal.reloadMetadataConfirm(activeAlbum.title)
  );
  if (!confirmed) return;

  try {
    setIsReloadingMetadata(true);
    const result = await invoke<ReloadAlbumResult>("reload_album_metadata", {
      albumId: activeAlbum.id,
    });
    setActiveAlbum(result.album);
    setTracks(result.tracks);
    setSelectedTrackIds(new Set());
    setLastSelectedTrackIndex(null);
    setIsAddingAlbumTag(false);
    setNewAlbumTag("");
    setBatchTrackTag("");
    onAlbumMetadataReloaded?.(
      result.album,
      result.tracks,
      t.albumDetailModal.reloadMetadataSuccess
    );
  } catch (err) {
    console.error("Failed to reload album metadata", err);
    alert(t.albumDetailModal.reloadMetadataError(err));
  } finally {
    setIsReloadingMetadata(false);
  }
};

const handleSaveAlbumTitle = async () => {
  if (!activeAlbum) return;
  const trimmed = editingTitle.trim();
  if (!trimmed) return;
  if (trimmed === activeAlbum.title) {
    setIsEditingTitle(false);
    return;
  }
  try {
    const updatedAlbum = await invoke<Album>("update_album_title", {
      albumId: activeAlbum.id,
      title: trimmed,
    });
    setActiveAlbum(updatedAlbum);
    setIsEditingTitle(false);
    onAlbumUpdated?.(updatedAlbum);
    onTagsChanged?.();
  } catch (err) {
    console.error("Failed to update album title", err);
    alert(t.albumDetailModal.updateAlbumTitleError(err));
  }
};

const handleChangeCover = async () => {
  if (!activeAlbum) return;
  try {
    const selected = await open({
      multiple: false,
      filters: [
        {
          name: "Images",
          extensions: ["jpg", "jpeg", "png", "webp", "avif", "bmp", "gif"],
        },
      ],
      title: t.albumDetailModal.changeCoverTip,
    });

    if (!selected) return;

    const filePath = typeof selected === "string" ? selected : selected[0];
    if (!filePath) return;

    setIsUpdatingCover(true);
    const updatedAlbum = await invoke<Album>("update_album_cover", {
      albumId: activeAlbum.id,
      sourceFilePath: filePath,
    });

    setActiveAlbum(updatedAlbum);
    setCoverCacheBuster(Date.now());
    onAlbumUpdated?.(updatedAlbum, t.albumDetailModal.changeCoverSuccess);
    onTagsChanged?.();
  } catch (err) {
    console.error("Failed to update album cover", err);
    alert(t.albumDetailModal.changeCoverError(err));
  } finally {
    setIsUpdatingCover(false);
  }
};

const handleResetCover = async (e: React.MouseEvent) => {
  e.stopPropagation();
  if (!activeAlbum || !activeAlbum.cover_url) return;
  const confirmed = window.confirm(t.albumDetailModal.resetCoverConfirm);
  if (!confirmed) return;

  try {
    setIsUpdatingCover(true);
    const updatedAlbum = await invoke<Album>("reset_album_cover", {
      albumId: activeAlbum.id,
    });
    setActiveAlbum(updatedAlbum);
    setCoverCacheBuster(Date.now());
    onAlbumUpdated?.(updatedAlbum, t.albumDetailModal.changeCoverSuccess);
    onTagsChanged?.();
  } catch (err) {
    console.error("Failed to reset album cover", err);
    alert(t.albumDetailModal.changeCoverError(err));
  } finally {
    setIsUpdatingCover(false);
  }
};

if (!activeAlbum) return null;

return (
  <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6 animate-in fade-in duration-150">
    <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-[95vw] max-h-[90vh] flex flex-col shadow-2xl overflow-hidden select-none">
      {/* Modal Header */}
      <div className="p-6 border-b border-zinc-800/80 flex flex-col gap-4 bg-zinc-900/90">
        {/* Top Row: Album Info & Close Button */}
        <div className="flex items-start justify-between gap-4">
          <div className="flex gap-4 min-w-0 flex-1">
            {/* Album Cover & Change Overlay */}
            <div className="relative group/cover h-24 w-24 rounded-lg overflow-hidden bg-zinc-950 border border-zinc-800 shrink-0 flex items-center justify-center shadow-inner select-none">
              {activeAlbum.cover_url ? (
                <img
                  src={`${convertFileSrc(activeAlbum.cover_url)}?t=${coverCacheBuster}`}
                  alt={activeAlbum.title}
                  className="h-full w-full object-cover transition-transform duration-200 group-hover/cover:scale-105"
                />
              ) : (
                <Disc3 className="h-10 w-10 text-zinc-600" />
              )}

              {/* Updating Overlay */}
              {isUpdatingCover && (
                <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center gap-1 z-10">
                  <Loader2 className="h-6 w-6 text-indigo-400 animate-spin" />
                </div>
              )}

              {/* Hover Action Overlay */}
              {!isUpdatingCover && (
                <div className="absolute inset-0 bg-black/60 opacity-0 group-hover/cover:opacity-100 flex flex-col items-center justify-center transition-all duration-200">
                  <button
                    type="button"
                    onClick={handleChangeCover}
                    className="w-full h-full flex flex-col items-center justify-center text-white cursor-pointer p-1 text-center hover:bg-black/25 active:scale-95 transition"
                    title={t.albumDetailModal.changeCoverTip}
                  >
                    <Image className="h-5 w-5 text-zinc-100 mb-1 group-hover/cover:scale-110 transition-transform" />
                    <span className="text-[10px] font-medium leading-tight text-zinc-200 drop-shadow-sm">
                      {t.albumDetailModal.changeCover}
                    </span>
                  </button>

                  {/* Reset Cover Button (only if cover exists) */}
                  {activeAlbum.cover_url && (
                    <button
                      type="button"
                      onClick={handleResetCover}
                      className="absolute top-1 right-1 p-1 rounded-md bg-zinc-900/90 hover:bg-red-950 text-zinc-400 hover:text-red-400 border border-zinc-700/70 transition cursor-pointer active:scale-90"
                      title={t.albumDetailModal.resetCoverTip}
                    >
                      <RotateCcw className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="flex flex-col justify-center min-w-0 flex-1">
              {isEditingTitle ? (
                <div className="flex items-center gap-2 min-w-0">
                  <input
                    type="text"
                    value={editingTitle}
                    onChange={(e) => setEditingTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleSaveAlbumTitle();
                      if (e.key === "Escape") {
                        setIsEditingTitle(false);
                        setEditingTitle(activeAlbum.title);
                      }
                    }}
                    placeholder={t.albumDetailModal.albumTitlePlaceholder}
                    autoFocus
                    className="text-base sm:text-lg font-bold px-2.5 py-0.5 rounded-lg bg-zinc-950 border border-indigo-500/60 text-zinc-100 focus:outline-none focus:border-indigo-400 min-w-0 flex-1 max-w-md"
                  />
                  <button
                    type="button"
                    disabled={!editingTitle.trim()}
                    onClick={handleSaveAlbumTitle}
                    className="text-xs px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 active:scale-95 disabled:opacity-40 disabled:pointer-events-none text-white font-medium transition cursor-pointer shadow-sm shrink-0"
                  >
                    {t.common.save}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setIsEditingTitle(false);
                      setEditingTitle(activeAlbum.title);
                    }}
                    className="text-xs px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 active:scale-95 text-zinc-300 border border-zinc-700/80 font-medium transition cursor-pointer shadow-sm shrink-0"
                  >
                    {t.common.cancel}
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2 min-w-0">
                  <h2 className="text-lg font-bold text-zinc-100 truncate select-text" title={activeAlbum.title}>
                    {activeAlbum.title}
                  </h2>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingTitle(activeAlbum.title);
                      setIsEditingTitle(true);
                    }}
                    className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition cursor-pointer shrink-0"
                    title={t.albumDetailModal.editAlbumTitleTip}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {(() => {
                const { artistPrimaryTag, secondRowTags } = getAlbumDisplayTags(activeAlbum, availableTags, ignoreLeadingThe);
                const primarySet = new Set((activeAlbum.primary_tags || []).map((t) => t.toLowerCase()));

                return (
                  <>
                    {/* Artist Primary Tag (アルバムタイトル直下) */}
                    {artistPrimaryTag && (
                      <div className="flex items-center mt-1">
                        {(() => {
                          const category = getTagCategory(artistPrimaryTag);
                          const isPrimary = primarySet.has(artistPrimaryTag.toLowerCase());
                          return (
                            <span
                              className={`group/tag inline-flex items-center gap-2 text-xs sm:text-sm font-medium pl-2.5 pr-2 py-1 rounded-full border shadow-sm ${tagColorClasses[category] || tagColorClasses.artist
                                }`}
                              title={artistPrimaryTag}
                            >
                              <button
                                type="button"
                                onClick={() => handleTogglePrimaryTag(artistPrimaryTag, isPrimary)}
                                className="p-0.5 rounded cursor-pointer hover:scale-110 active:scale-95 transition"
                                title={t.albumDetailModal.unsetPrimaryTip}
                              >
                                <Star className="h-3.5 w-3.5 fill-current shrink-0 text-emerald-400" />
                              </button>
                              <span className="select-text cursor-text text-zinc-100 font-medium">
                                {artistPrimaryTag}
                              </span>
                              <button
                                onClick={() => handleRemoveAlbumTag(artistPrimaryTag)}
                                className="opacity-60 hover:opacity-100 hover:text-red-400 cursor-pointer select-none ml-0.5"
                                title={t.albumDetailModal.removeTagTip}
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </span>
                          );
                        })()}
                      </div>
                    )}

                    {/* Album Tags with Edit, Primary Switch & Delete (2行目: ジャンルPrimary, リリース年Primary, 以降非Primaryテキスト昇順) */}
                    <div className="flex flex-wrap items-center gap-2 mt-2">
                      {secondRowTags.map((tName, i) => {
                        const category = getTagCategory(tName);
                        const isPrimary = primarySet.has(tName.toLowerCase());
                        const canBePrimary = ["genre", "artist", "release_year"].includes(category);
                        return (
                          <span
                            key={i}
                            className={`group/tag inline-flex items-center gap-2 text-xs sm:text-sm font-medium pl-2.5 pr-2 py-1 rounded-full border ${isPrimary ? "shadow-sm font-medium" : ""
                              } ${tagColorClasses[category]}`}
                          >
                            {isPrimary ? (
                              <button
                                type="button"
                                onClick={() => handleTogglePrimaryTag(tName, isPrimary)}
                                className="p-0.5 rounded cursor-pointer hover:scale-110 active:scale-95 transition"
                                title={t.albumDetailModal.unsetPrimaryTip}
                              >
                                <Star
                                  className={`h-3.5 w-3.5 fill-current shrink-0 ${category === "genre"
                                      ? "text-amber-400"
                                      : category === "release_year"
                                        ? "text-sky-400"
                                        : "text-emerald-400"
                                    }`}
                                />
                              </button>
                            ) : canBePrimary ? (
                              <button
                                type="button"
                                onClick={() => handleTogglePrimaryTag(tName, isPrimary)}
                                className="p-0.5 rounded cursor-pointer hover:scale-110 active:scale-95 transition"
                                title={t.albumDetailModal.setPrimaryTip(t.categories[category] || category)}
                              >
                                <span className="relative flex items-center justify-center group/star w-3.5 h-3.5">
                                  <span
                                    className={`h-2 w-2 rounded-full shrink-0 ${categoryDotClasses[category]} group-hover/star:opacity-0 transition-opacity`}
                                  />
                                  <Star className="h-3.5 w-3.5 text-zinc-400 hover:text-zinc-100 opacity-0 group-hover/star:opacity-100 absolute shrink-0 transition-opacity" />
                                </span>
                              </button>
                            ) : (
                              <span className="w-3.5 h-3.5 flex items-center justify-center p-0.5">
                                <span
                                  className={`h-2 w-2 rounded-full shrink-0 ${categoryDotClasses[category]}`}
                                />
                              </span>
                            )}
                            <span className="select-text cursor-text text-zinc-200">{tName}</span>
                            <button
                              onClick={() => handleRemoveAlbumTag(tName)}
                              className="opacity-60 hover:opacity-100 hover:text-red-400 cursor-pointer select-none ml-0.5"
                              title={t.albumDetailModal.removeTagTip}
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </span>
                        );
                      })}

                      {/* Add Album Tag Button / Input */}
                      {isAddingAlbumTag ? (
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={newAlbumTag}
                            onChange={(e) => {
                              const val = e.target.value;
                              setNewAlbumTag(val);
                              const lastSegment = val.split(";").pop()?.trim().toLowerCase() ?? "";
                              const matched = availableTags.find(
                                  (tag) => tag.name.toLowerCase() === lastSegment
                          );
                          if (matched) {
                            setNewAlbumTagCategory(matched.category);
                          }
                        }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") handleAddAlbumTag(newAlbumTag);
                            if (e.key === "Escape") setIsAddingAlbumTag(false);
                          }}
                          placeholder={t.albumDetailModal.albumTagPlaceholder}
                          autoFocus
                          className="text-xs sm:text-sm px-3 py-1 rounded-full bg-zinc-950 border border-indigo-500/60 text-zinc-100 w-28 sm:w-32 focus:outline-none"
                      />
                          <select
                            value={newAlbumTagCategory}
                            onChange={(e) => setNewAlbumTagCategory(e.target.value as TagCategory)}
                            className="text-xs sm:text-sm px-2 py-1 rounded-lg bg-zinc-950 border border-zinc-700 text-zinc-300 focus:outline-none"
                            aria-label={t.albumDetailModal.albumTagCategoryAria}
                          >
                            {tagCategories.map((category) => (
                              <option key={category.value} value={category.value}>
                                {t.categories[category.value] || category.label}
                              </option>
                            ))}
                          </select>
                          <button
                            onClick={() => handleAddAlbumTag(newAlbumTag)}
                            className="text-xs sm:text-sm px-3 py-1 rounded-full bg-indigo-600 text-white hover:bg-indigo-500 cursor-pointer font-medium"
                          >
                            {t.albumDetailModal.addAlbumTagButton}
                          </button>
                          <button
                            onClick={() => {
                              setIsAddingAlbumTag(false);
                              setNewAlbumTag("");
                            }}
                            className="text-zinc-500 hover:text-zinc-300 cursor-pointer p-0.5"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => setIsAddingAlbumTag(true)}
                          className="inline-flex items-center gap-1 text-xs sm:text-sm px-3 py-1 rounded-full bg-indigo-600 hover:bg-indigo-500 text-white transition cursor-pointer shadow-sm font-medium"
                        >
                          <Plus className="h-3.5 w-3.5" /> {t.albumDetailModal.addTagButton}
                        </button>
                      )}

                      <button
                        onClick={onClose}
                        className="inline-flex items-center gap-1 text-xs sm:text-sm px-3 py-1 rounded-full bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700/80 transition cursor-pointer shadow-sm font-medium"
                        title={t.albumDetailModal.finishEditingTip}
                      >
                        {t.albumDetailModal.finishEditingButton}
                      </button>
                    </div>
                  </>
                );
              })()}

              {/* Tag Suggestions for Album */}
              {isAddingAlbumTag && albumTagSuggestions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 mt-2 text-xs text-zinc-500">
                  <span>{t.common.candidates}</span>
                  {albumTagSuggestions.map((s) => (
                    <button
                      key={s.id}
                      onClick={() => {
                        const earlier = newAlbumTag
                          .split(";")
                          .slice(0, -1)
                          .map((p) => p.trim())
                          .filter(Boolean);
                        const combined = [...earlier, s.name].join(";");
                        handleAddAlbumTag(combined, s.category);
                      }}
                      className={`px-2 py-0.5 rounded border text-xs transition cursor-pointer flex items-center gap-0.5 hover:brightness-125 ${tagColorClasses[s.category] || "bg-zinc-800 text-zinc-300 border-zinc-700"
                        }`}
                      title={t.albumDetailModal.addTagSuggestTip(s.name, t.categories[s.category] || s.category)}
                    >
                      <span>+</span>
                      <span className="text-zinc-200">{s.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <button
            onClick={onClose}
            className="text-zinc-400 hover:text-zinc-100 p-1.5 rounded-lg hover:bg-zinc-800 transition cursor-pointer shrink-0"
            title={t.albumDetailModal.closeModalTip}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Action Buttons Row: Under Album Cover & Tags */}
        <div className="flex items-center justify-between pt-3 border-t border-zinc-800/60">
          <div className="flex items-center gap-2">
            {tracks.length > 0 && (
              <>
                <button
                  onClick={() => onPlayAlbum?.(activeAlbum, tracks)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white text-xs font-medium transition cursor-pointer shadow-sm"
                  title={t.albumDetailModal.playAlbumTip}
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  {t.common.play}
                </button>
                <button
                  onClick={() => onQueueAlbum?.(activeAlbum, tracks)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white text-xs font-medium transition cursor-pointer shadow-sm"
                  title={t.albumDetailModal.queueAlbumTip}
                >
                  <ListPlus className="h-3.5 w-3.5" />
                  {t.common.queue}
                </button>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            {/* Reload Metadata Button */}
            <button
              type="button"
              onClick={handleReloadMetadata}
              disabled={isReloadingMetadata || isDeleting}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-zinc-800/80 hover:bg-zinc-700/80 text-zinc-300 hover:text-zinc-100 border border-zinc-700/60 hover:border-zinc-600 text-xs font-medium transition cursor-pointer disabled:opacity-50"
              title={t.albumDetailModal.reloadMetadataTip}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isReloadingMetadata ? "animate-spin" : ""}`}
              />
              <span>{t.albumDetailModal.reloadMetadataButton}</span>
            </button>

            {/* Album Delete Button */}
            {onDeleteAlbum && (
              <button
                type="button"
                onClick={handleDeleteAlbum}
                disabled={isDeleting || isReloadingMetadata}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-zinc-800/80 hover:bg-red-950/50 text-zinc-400 hover:text-red-400 border border-zinc-700/60 hover:border-red-500/40 text-xs font-medium transition cursor-pointer disabled:opacity-50"
                title={t.albumDetailModal.deleteAlbumTip}
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t.common.delete}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Batch Selection & Editing Toolbar (スクロール領域外に固定) */}
      {!loadingTracks && sortedTracks.length > 0 && (
        <div className="border-b border-zinc-800/80 bg-zinc-900/95 px-4 py-2.5 space-y-2 shrink-0 z-20 shadow-xs">
          {/* Selection Toolbar Header */}
          <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-zinc-950/60 border border-zinc-800/80 text-xs">
            <div className="flex items-center gap-3 flex-wrap">
              <button
                type="button"
                onClick={handleToggleSelectAll}
                className="flex items-center gap-2 text-zinc-300 hover:text-white transition cursor-pointer select-none focus:outline-none"
                title={
                  selectedTrackIds.size === sortedTracks.length
                    ? t.albumDetailModal.deselectAllTip
                    : t.albumDetailModal.selectAllTip
                }
              >
                {selectedTrackIds.size === sortedTracks.length && sortedTracks.length > 0 ? (
                  <CheckSquare className="h-4 w-4 text-indigo-400" />
                ) : selectedTrackIds.size > 0 ? (
                  <MinusSquare className="h-4 w-4 text-indigo-400" />
                ) : (
                  <Square className="h-4 w-4 text-zinc-500 hover:text-zinc-400" />
                )}
                <span className="font-medium">
                  {selectedTrackIds.size === sortedTracks.length && sortedTracks.length > 0
                    ? t.albumDetailModal.deselectAllButton
                    : t.albumDetailModal.selectAllButton}
                </span>
              </button>

              {hasMultipleDiscs && (
                <div className="flex items-center gap-2 border-l border-zinc-800 pl-3 flex-wrap">
                  {uniqueDiscs.map((discNum) => {
                    const discTracks = sortedTracks.filter(
                      (t) => (t.disc_number ?? 1) === discNum
                    );
                    const allDiscSelected =
                      discTracks.length > 0 &&
                      discTracks.every((t) => selectedTrackIds.has(t.id));
                    const someDiscSelected = discTracks.some((t) =>
                      selectedTrackIds.has(t.id)
                    );
                    return (
                      <button
                        key={discNum}
                        type="button"
                        onClick={() => handleToggleSelectDisc(discNum)}
                        className={`flex items-center gap-1.5 px-2 py-0.5 rounded-md border transition cursor-pointer select-none focus:outline-none ${allDiscSelected
                            ? "bg-indigo-500/20 text-indigo-300 border-indigo-500/40 font-medium"
                            : someDiscSelected
                              ? "bg-indigo-500/10 text-indigo-300 border-indigo-500/30"
                              : "bg-zinc-900/80 text-zinc-300 hover:text-white hover:bg-zinc-800/80 border-zinc-800"
                          }`}
                        title={
                          allDiscSelected
                            ? t.albumDetailModal.deselectDiscTip(discNum)
                            : t.albumDetailModal.selectDiscTip(discNum)
                        }
                      >
                        {allDiscSelected ? (
                          <CheckSquare className="h-3.5 w-3.5 text-indigo-400 shrink-0" />
                        ) : someDiscSelected ? (
                          <MinusSquare className="h-3.5 w-3.5 text-indigo-400 shrink-0" />
                        ) : (
                          <Square className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                        )}
                        <span>Disc {discNum}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {selectedTrackIds.size > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 text-[11px] font-medium">
                  {t.albumDetailModal.selectedTracksCount(selectedTrackIds.size, sortedTracks.length)}
                </span>
              )}
            </div>

            {selectedTrackIds.size > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSelectedTrackIds(new Set());
                  setLastSelectedTrackIndex(null);
                }}
                className="flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-zinc-800/80 hover:bg-red-950/50 active:scale-95 text-zinc-400 hover:text-red-400 border border-zinc-700/60 hover:border-red-500/40 text-[11px] font-medium transition cursor-pointer shadow-xs select-none"
                title={t.albumDetailModal.deselectButton}
              >
                <X className="h-3 w-3 shrink-0" />
                <span>{t.albumDetailModal.deselectButton}</span>
              </button>
            )}
          </div>

          {/* Batch Tag Editing Panel */}
          {selectedTrackIds.size > 0 && (
            <div className="p-3.5 rounded-xl bg-zinc-950/90 border border-indigo-500/40 shadow-xl space-y-3 animate-in fade-in duration-150 max-h-[35vh] overflow-y-auto">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-300">
                  <Tag className="h-3.5 w-3.5" />
                  <span>{t.albumDetailModal.batchEditTitle(selectedTrackIds.size)}</span>
                </div>
                <span className="hidden sm:flex items-center gap-1.5 text-xs text-zinc-500">
                  <span>💡</span>
                  <span>{t.albumDetailModal.batchRangeHint}</span>
                </span>
              </div>

              {/* Batch Tag Add Inputs */}
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="text"
                  value={batchTrackTag}
                  onChange={(e) => {
                    const val = e.target.value;
                    setBatchTrackTag(val);
                    const lastSegment = val.split(";").pop()?.trim().toLowerCase() ?? "";
                    const matched = availableTags.find(
                        (item) => item.name.toLowerCase() === lastSegment
                );
                if (matched) {
                  setBatchTrackTagCategory(matched.category);
                      }
                    }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleBatchAddTrackTag(batchTrackTag);
                  if (e.key === "Escape") setBatchTrackTag("");
                }}
                placeholder={
                  selectedTrackIds.size === 1
                    ? t.albumDetailModal.trackTagPlaceholder
                    : t.albumDetailModal.batchTagPlaceholder
                }
                className="text-xs px-2.5 py-1 rounded-lg bg-zinc-900 border border-indigo-500/60 text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-indigo-400 w-44"
                  />
                <select
                  value={batchTrackTagCategory}
                  onChange={(e) => setBatchTrackTagCategory(e.target.value as TagCategory)}
                  className="text-xs px-2 py-1 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-300 focus:outline-none"
                  aria-label={t.albumDetailModal.batchTagCategoryAria}
                >
                  {tagCategories.map((category) => (
                    <option key={category.value} value={category.value}>
                      {t.categories[category.value] || category.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!batchTrackTag.split(";").some((t) => t.trim().length > 0)}
                  onClick={() => handleBatchAddTrackTag(batchTrackTag)}
                  className="text-xs px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 active:scale-95 disabled:opacity-40 disabled:pointer-events-none text-white font-medium transition cursor-pointer shadow-sm flex items-center gap-1"
                >
                  <Plus className="h-3 w-3" />
                  {selectedTrackIds.size === 1
                    ? t.albumDetailModal.addAlbumTagButton
                    : t.albumDetailModal.batchAddButton}
                </button>
              </div>

              {/* Tag Suggestions for Batch */}
              {batchTagSuggestions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-zinc-400">
                  <span className="text-zinc-500 text-xs">{t.common.candidates}</span>
                  {batchTagSuggestions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        const earlier = batchTrackTag
                          .split(";")
                          .slice(0, -1)
                          .map((p) => p.trim())
                          .filter(Boolean);
                        const combined = [...earlier, s.name].join(";");
                        handleBatchAddTrackTag(combined, s.category);
                      }}
                      className={`px-2 py-0.5 rounded border text-xs transition cursor-pointer hover:brightness-125 flex items-center gap-0.5 ${tagColorClasses[s.category] || "bg-zinc-800 text-zinc-300 border-zinc-700"
                        }`}
                      title={
                        selectedTrackIds.size === 1
                          ? t.albumDetailModal.addTagSuggestTip(
                            s.name,
                            t.categories[s.category] || s.category
                          )
                          : t.albumDetailModal.batchAddTagSuggestTip(
                            selectedTrackIds.size,
                            s.name
                          )
                      }
                    >
                      <span>+</span>
                      <span className="text-zinc-200">{s.name}</span>
                    </button>
                  ))}
                </div>
              )}

              {/* Existing Tags in Selected Tracks (with batch remove) */}
              {selectedTrackTagsSummary.length > 0 && (
                <div className="pt-2 border-t border-zinc-800/80">
                  <div className="text-xs text-zinc-400 mb-2 flex items-center gap-1 font-medium">
                    <span>{t.albumDetailModal.batchAttachedTagsLabel}</span>
                  </div>
                  <div className="flex flex-wrap gap-2 max-h-28 overflow-y-auto pr-1">
                    {selectedTrackTagsSummary.map((item) => {
                      const category = getTagCategory(item.name);
                      return (
                        <span
                          key={item.name}
                          className={`inline-flex items-center gap-2 text-xs sm:text-sm font-medium pl-3 pr-2.5 py-1 rounded-full border ${tagColorClasses[category]}`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full shrink-0 ${categoryDotClasses[category]}`}
                          />
                          <span className="select-text cursor-text text-zinc-200">{item.name}</span>
                          {selectedTrackIds.size > 1 && (
                            <span className="text-xs opacity-70 font-mono select-none">
                              ({item.count}/{selectedTrackIds.size})
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => handleBatchRemoveTrackTag(item.name)}
                            className="opacity-60 hover:opacity-100 hover:text-red-400 cursor-pointer ml-0.5 select-none"
                            title={
                              selectedTrackIds.size === 1
                                ? t.albumDetailModal.removeTagTip
                                : t.albumDetailModal.batchRemoveTagTip(item.name)
                            }
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tracks List */}
      <div className="flex-1 overflow-y-auto">
        {loadingTracks ? (
          <div className="py-12 text-center text-xs text-zinc-500">{t.albumDetailModal.loadingTracks}</div>
        ) : sortedTracks.length === 0 ? (
          <div className="py-12 text-center text-xs text-zinc-500">{t.albumDetailModal.noTracks}</div>
        ) : (
          <div className="flex flex-col divide-y divide-zinc-800/40 px-4 py-2 pb-4">
            {sortedTracks.map((track, idx) => {
              const currentDisc = track.disc_number ?? 1;
              const prevDisc = idx > 0 ? (sortedTracks[idx - 1].disc_number ?? 1) : null;
              const showDiscHeader = hasMultipleDiscs && (idx === 0 || currentDisc !== prevDisc);
              const isSelected = selectedTrackIds.has(track.id);
              const discTracks = showDiscHeader
                ? sortedTracks.filter((t) => (t.disc_number ?? 1) === currentDisc)
                : [];
              const allDiscSelected =
                discTracks.length > 0 && discTracks.every((t) => selectedTrackIds.has(t.id));
              const someDiscSelected = discTracks.some((t) => selectedTrackIds.has(t.id));

              return (
                <React.Fragment key={track.id}>
                  {showDiscHeader && (
                    <div className="flex items-center py-2 px-7 -mx-4 text-[11px] font-semibold text-indigo-400 bg-zinc-900/95 border-b border-zinc-800 sticky top-0 backdrop-blur-md z-10 shadow-xs">
                      <button
                        type="button"
                        onClick={() => handleToggleSelectDisc(currentDisc)}
                        className="flex items-center gap-2.5 text-indigo-400 hover:text-indigo-300 transition cursor-pointer select-none focus:outline-none group/disc"
                        title={
                          allDiscSelected
                            ? t.albumDetailModal.deselectDiscTip(currentDisc)
                            : t.albumDetailModal.selectDiscTip(currentDisc)
                        }
                      >
                        <span className="p-1 -ml-1 text-zinc-500 group-hover/disc:text-zinc-200 transition shrink-0 flex items-center justify-center">
                          {allDiscSelected ? (
                            <CheckSquare className="h-4 w-4 text-indigo-400" />
                          ) : someDiscSelected ? (
                            <MinusSquare className="h-4 w-4 text-indigo-400" />
                          ) : (
                            <Square className="h-4 w-4 text-zinc-500 group-hover/disc:text-zinc-300" />
                          )}
                        </span>
                        <span className="flex items-center gap-1.5">
                          <Disc3 className="h-3.5 w-3.5" />
                          <span>Disc {currentDisc}</span>
                        </span>
                      </button>
                    </div>
                  )}
                  <div
                    id={`modal-track-${track.id}`}
                    className={`group py-2.5 px-3 flex items-center justify-between rounded-lg hover:bg-zinc-800/50 transition cursor-pointer text-xs ${isSelected
                        ? "bg-indigo-950/40"
                        : currentPlayingTrackId === track.id
                          ? "bg-indigo-950/25 border border-indigo-500"
                          : ""
                      }`}
                    onClick={(e) => {
                      if (selectedTrackIds.size > 0 && e.shiftKey) {
                        e.preventDefault();
                        window.getSelection()?.removeAllRanges();
                        handleToggleTrackSelect(track.id, idx, e);
                        return;
                      }
                      if (window.getSelection()?.toString()) {
                        return;
                      }
                      if (onPlayTrack) {
                        onPlayTrack(track, activeAlbum);
                      } else {
                        onSelectTrack?.(track, activeAlbum);
                      }
                    }}
                  >
                    <div className="flex items-center gap-2.5 truncate">
                      {/* Track Selection Checkbox */}
                      <button
                        type="button"
                        onClick={(e) => handleToggleTrackSelect(track.id, idx, e)}
                        className="p-1 -ml-1 text-zinc-500 hover:text-zinc-200 transition cursor-pointer shrink-0 focus:outline-none"
                        title={t.albumDetailModal.trackSelectionCheckboxTip}
                      >
                        {isSelected ? (
                          <CheckSquare className="h-4 w-4 text-indigo-400" />
                        ) : (
                          <Square className="h-4 w-4 text-zinc-600 group-hover:text-zinc-400" />
                        )}
                      </button>

                      <span className="w-5 text-zinc-500 font-mono text-center text-[11px] shrink-0">
                        {track.track_number ?? "-"}
                      </span>
                      <div className="flex flex-col truncate">
                        <div className="flex items-center gap-2 truncate">
                          <span
                            className={`font-medium transition truncate select-text ${currentPlayingTrackId === track.id
                                ? "text-indigo-400"
                                : isSelected
                                  ? "text-indigo-200 font-semibold"
                                  : "text-zinc-200 group-hover:text-indigo-300"
                              }`}
                          >
                            {track.title}
                          </span>
                          {currentPlayingTrackId === track.id && isPlaying && (
                            <Volume2 className="h-3.5 w-3.5 text-indigo-400 shrink-0 animate-pulse" />
                          )}
                        </div>
                        {track.artist && (
                          <div className="flex items-center gap-2 text-[10px] text-zinc-500 truncate">
                            <span className="select-text">{track.artist}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    <div
                      className="flex items-center gap-3 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                    >
                      {/* Track tags list */}
                      <div className="flex items-center gap-1.5 flex-wrap max-w-xs sm:max-w-sm">
                        {track.tags.map((tName, tagIdx) => {
                          const category = getTagCategory(tName);
                          return (
                            <span
                              key={tagIdx}
                              className={`inline-flex items-center gap-1.5 text-xs font-medium pl-2.5 pr-2 py-0.5 rounded-md border ${tagColorClasses[category]}`}
                            >
                              <span
                                className={`h-2 w-2 rounded-full shrink-0 ${categoryDotClasses[category]}`}
                              />
                              <span className="select-text cursor-text text-zinc-200">{tName}</span>
                            </span>
                          );
                        })}
                      </div>

                      {onQueueTrack && (
                        queuedTrackIds.has(track.id) ? (
                          <span
                            className="w-28 py-1 rounded-md bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 text-xs font-medium select-none flex items-center justify-center gap-1.5 shrink-0"
                            title={t.albumDetailModal.queuedTip}
                          >
                            <Check className="h-3.5 w-3.5 text-indigo-400 shrink-0" />
                            <span className="text-[11px] whitespace-nowrap">{t.albumDetailModal.queuedLabel}</span>
                          </span>
                        ) : (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onQueueTrack(track, activeAlbum);
                            }}
                            className="w-28 py-1 rounded-md bg-zinc-800/40 text-zinc-400 border border-zinc-700/40 group-hover:bg-indigo-600 group-hover:hover:bg-indigo-500 group-hover:text-white group-hover:border-transparent group-hover:shadow-sm active:scale-98 font-medium text-xs transition cursor-pointer flex items-center justify-center gap-1.5 shrink-0"
                            title={t.albumDetailModal.queueTrackTip}
                          >
                            <ListPlus className="h-3.5 w-3.5 shrink-0" />
                            <span className="text-[11px] whitespace-nowrap">{t.common.queue}</span>
                          </button>
                        )
                      )}

                      <span className="text-[11px] text-zinc-500 font-mono w-10 text-right">
                        {formatDuration(track.duration_secs)}
                      </span>
                    </div>
                  </div>
                </React.Fragment>
              );
            })}
          </div>
        )}
      </div>
    </div>
  </div>
);
};
