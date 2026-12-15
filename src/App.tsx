import { useState, useEffect, useRef, useMemo } from "react";
import {
  DatabasePlus,
  Disc3,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  RefreshCw,
  Music2,
  ListMusic,
  Shuffle,
  Repeat,
  Repeat1,
  Check,
  ArrowUpDown,
  Search,
  X,
  Settings,
} from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";

import {
  Album,
  LibraryData,
  PlaybackStatus,
  Playlist,
  RepeatMode,
  Track,
  TrackWithAlbum,
  categoryDotClasses,
  AlbumSortOrder,
  TrackSortOrder,
  TagCategory,
} from "./types/music";
import { TagSidebar } from "./components/TagSidebar";
import { AlbumGrid } from "./components/AlbumGrid";
import { TrackList } from "./components/TrackList";
import { QueueModal } from "./components/QueueModal";
import { AlbumDetailModal } from "./components/AlbumDetailModal";
import { AlbumSortSelect } from "./components/AlbumSortSelect";
import { TrackSortSelect } from "./components/TrackSortSelect";
import { SettingsModal } from "./components/SettingsModal";
import { PlaybackErrorModal, PlaybackErrorInfo } from "./components/PlaybackErrorModal";
import { useTranslation } from "./i18n";
import { getStoredIgnoreLeadingThe, compareArtistText } from "./utils/sortUtils";
import { generateDecadeTags, albumMatchesTag, isDecadeTag } from "./utils/decadeUtils";
import "./App.css";

function App() {
  const { t } = useTranslation();
  const [library, setLibrary] = useState<LibraryData>({
    albums: [],
    tags: [],
    total_tracks: 0,
  });
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [matchAll, setMatchAll] = useState(true); // AND vs OR
  const [ignoreLeadingThe, setIgnoreLeadingThe] = useState<boolean>(getStoredIgnoreLeadingThe);
  const [loading, setLoading] = useState(false);
  const [loadingMessage, setLoadingMessage] = useState<string | null>(null);

  // Playback & Queue States
  const [queue, setQueue] = useState<TrackWithAlbum[]>([]);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [isPlaying, setIsPlaying] = useState(false);
  const [positionSecs, setPositionSecs] = useState(0);
  const [durationSecs, setDurationSecs] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const [isMuted, setIsMuted] = useState(false);
  const [shuffle, setShuffle] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>("off");
  const [isQueueOpen, setIsQueueOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  // View Mode & Tracks by Tag
  const [viewMode, setViewMode] = useState<"albums" | "tracks">("albums");
  const [albumSearchQuery, setAlbumSearchQuery] = useState("");
  const [trackSearchQuery, setTrackSearchQuery] = useState("");
  const [tagTracks, setTagTracks] = useState<TrackWithAlbum[]>([]);
  const [loadingTagTracks, setLoadingTagTracks] = useState(false);

  // Album Detail / Tag Edit Modal state
  const [modalAlbum, setModalAlbum] = useState<Album | null>(null);
  const [modalTrackId, setModalTrackId] = useState<number | null>(null);

  // Toast Notification
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = (msg: string) => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToastMessage(msg);
    toastTimeoutRef.current = setTimeout(() => {
      setToastMessage(null);
    }, 2500);
  };

  // Playback Error Modal state
  const [playbackError, setPlaybackError] = useState<PlaybackErrorInfo | null>(null);

  const showPlaybackError = (
    track?: Track | TrackWithAlbum | null,
    err?: unknown
  ) => {
    const rawErrorStr =
      typeof err === "string"
        ? err
        : err instanceof Error
          ? err.message
          : String(err ?? "");
    const isFileNotFound =
      rawErrorStr.includes("ファイルが存在しません") ||
      rawErrorStr.toLowerCase().includes("not found");

    setPlaybackError({
      trackTitle: track?.title,
      artist: track
        ? "artist" in track && track.artist
          ? track.artist
          : "album_artist" in track
            ? track.album_artist
            : undefined
        : undefined,
      albumTitle: track && "album_title" in track ? track.album_title : undefined,
      filePath: track?.file_path,
      rawError: err,
      isFileNotFound,
    });
  };

  const isSeeking = useRef(false);
  const currentTrack = currentIndex >= 0 && currentIndex < queue.length ? queue[currentIndex] : null;

  // キューに曲が追加された際、未選択なら先頭曲（インデックス0）を選択状態にする
  useEffect(() => {
    if (queue.length > 0) {
      if (currentIndex < 0) {
        setCurrentIndex(0);
        setDurationSecs(queue[0].duration_secs);
        setPositionSecs(0);
      } else if (currentIndex >= queue.length) {
        setCurrentIndex(queue.length - 1);
        setDurationSecs(queue[queue.length - 1].duration_secs);
      }
    } else {
      if (currentIndex !== -1) {
        setCurrentIndex(-1);
        setPositionSecs(0);
        setDurationSecs(0);
      }
    }
  }, [queue, currentIndex]);

  // 初回マウント時にDBからライブラリおよびプレイリストを復元
  useEffect(() => {
    loadLibrary();
    loadPlaylists();
  }, []);

  const loadLibrary = async () => {
    try {
      const data = await invoke<LibraryData>("get_library_data");
      setLibrary(data);
    } catch (e) {
      console.error("Failed to load library", e);
    }
  };

  const loadPlaylists = async () => {
    try {
      const list = await invoke<Playlist[]>("get_playlists");
      setPlaylists(list);
    } catch (e) {
      console.error("Failed to load playlists", e);
    }
  };

  // トラック一覧の取得済み条件を追跡（条件変更時やライブラリ更新時に過不足なく再取得）
  const lastFetchedConditionRef = useRef<string | null>(null);

  const loadTagTracks = async (tags: string[], isMatchAll: boolean) => {
    setLoadingTagTracks(true);
    try {
      const result = await invoke<TrackWithAlbum[]>("get_tracks_by_tags", {
        tags,
        matchAll: isMatchAll,
      });
      setTagTracks(result);
    } catch (e) {
      console.error("Failed to load tracks by tags", e);
      setTagTracks([]);
    } finally {
      setLoadingTagTracks(false);
    }
  };

  const invalidateTagTracks = () => {
    lastFetchedConditionRef.current = null;
    if (viewMode === "tracks") {
      const currentKey = `${[...selectedTags].sort().join(",")}|${matchAll}`;
      lastFetchedConditionRef.current = currentKey;
      loadTagTracks(selectedTags, matchAll);
    }
  };

  // タグ選択変更または曲タブ表示時のトラック取得
  useEffect(() => {
    if (viewMode === "tracks") {
      const currentKey = `${[...selectedTags].sort().join(",")}|${matchAll}`;
      if (lastFetchedConditionRef.current !== currentKey) {
        lastFetchedConditionRef.current = currentKey;
        loadTagTracks(selectedTags, matchAll);
      }
    }
  }, [viewMode, selectedTags, matchAll]);

  const handleSwitchViewMode = (mode: "albums" | "tracks") => {
    setViewMode(mode);
  };

  // 再生位置とステータスの同期ポーリング
  useEffect(() => {
    if (!isPlaying) return;

    const timer = setInterval(async () => {
      if (isSeeking.current) return;

      try {
        const status = await invoke<PlaybackStatus>("get_playback_status");
        if (status.duration_secs > 0) {
          setDurationSecs(status.duration_secs);
        }
        setPositionSecs(status.position_secs);
        setIsPlaying(status.is_playing);

        // 曲の終了検出（自然終了）
        if (
          !status.is_playing &&
          status.duration_secs > 0 &&
          status.position_secs >= status.duration_secs - 0.8
        ) {
          handleTrackEnded();
        }
      } catch (e) {
        console.error("Failed to get playback status", e);
      }
    }, 250);

    return () => clearInterval(timer);
  }, [isPlaying, queue, currentIndex, repeatMode, shuffle]);

  const handleTrackEnded = () => {
    if (repeatMode === "one" && currentTrack) {
      handlePlayTrackAtIndex(currentIndex);
      return;
    }
    handleNext();
  };

  const handleOpenDirectory = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t.app.selectMusicFolder,
      });

      let dirPath: string | null = null;
      if (typeof selected === "string") {
        dirPath = selected;
      } else if (Array.isArray(selected) && (selected as unknown[]).length > 0) {
        dirPath = String((selected as unknown[])[0]);
      }

      if (dirPath) {
        setLoading(true);
        setLoadingMessage(t.app.scanning(dirPath));

        try {
          const result = await invoke<LibraryData>("scan_music_directory", {
            dirPath,
          });
          setSelectedTags([]);
          setLibrary(result);
          loadPlaylists();
          invalidateTagTracks();
          if (result.albums.length === 0) {
            alert(t.app.noMusicFilesFound(dirPath));
          }
        } catch (scanErr) {
          console.error("Scan error", scanErr);
          alert(t.app.scanError(scanErr));
        } finally {
          setLoading(false);
          setLoadingMessage(null);
        }
      }
    } catch (err) {
      console.error("Dialog error", err);
    }
  };

  // 指定インデックスの曲を再生
  const handlePlayTrackAtIndex = async (
    index: number,
    queueToPlay: TrackWithAlbum[] = queue
  ) => {
    if (index < 0 || index >= queueToPlay.length) return;
    const track = queueToPlay[index];
    setCurrentIndex(index);
    setPositionSecs(0);
    setDurationSecs(track.duration_secs);

    try {
      await invoke<PlaybackStatus>("play_track", {
        filePath: track.file_path,
      });
      setIsPlaying(true);
    } catch (err) {
      console.error("Play track error", err);
      setIsPlaying(false);
      showPlaybackError(track, err);
    }
  };

  // 単曲の即座再生（キューに追加して再生）
  const handlePlaySingleTrack = async (
    track: Track | TrackWithAlbum,
    album?: Album
  ) => {
    const trackWithAlbum: TrackWithAlbum = {
      ...track,
      album_title: "album_title" in track ? track.album_title : album?.title ?? "",
      album_artist: "album_artist" in track ? track.album_artist : album?.artist ?? "",
      cover_url: "cover_url" in track ? track.cover_url : album?.cover_url,
    };

    const existingIdx = queue.findIndex((t) => t.id === trackWithAlbum.id);
    if (existingIdx >= 0) {
      handlePlayTrackAtIndex(existingIdx);
    } else {
      const insertIdx = currentIndex >= 0 ? currentIndex + 1 : queue.length;
      const newQueue = [...queue];
      newQueue.splice(insertIdx, 0, trackWithAlbum);
      setQueue(newQueue);
      handlePlayTrackAtIndex(insertIdx, newQueue);
    }
  };

  // 単曲を再生キューの末尾に追加
  const handleQueueSingleTrack = (
    track: Track | TrackWithAlbum,
    album?: Album
  ) => {
    if (queue.some((t) => t.id === track.id)) {
      showToast(t.trackList.queuedTip);
      return;
    }

    const trackWithAlbum: TrackWithAlbum = {
      ...track,
      album_title: "album_title" in track ? track.album_title : album?.title ?? "",
      album_artist: "album_artist" in track ? track.album_artist : album?.artist ?? "",
      cover_url: "cover_url" in track ? track.cover_url : album?.cover_url,
    };

    setQueue((prev) => [...prev, trackWithAlbum]);
    showToast(t.toast.trackAddedToQueue(track.title));
  };

  // アルバム全曲再生
  const handlePlayAlbum = async (album: Album, albumTracks: Track[]) => {
    const sortedTracks = [...albumTracks].sort((a, b) => {
      const discA = a.disc_number ?? 1;
      const discB = b.disc_number ?? 1;
      if (discA !== discB) return discA - discB;
      const trackA = a.track_number ?? 9999;
      const trackB = b.track_number ?? 9999;
      if (trackA !== trackB) return trackA - trackB;
      return a.title.localeCompare(b.title);
    });

    const albumQueue: TrackWithAlbum[] = sortedTracks.map((t) => ({
      ...t,
      album_title: album.title,
      album_artist: album.artist,
      cover_url: album.cover_url,
    }));

    setQueue(albumQueue);
    if (albumQueue.length > 0) {
      handlePlayTrackAtIndex(0, albumQueue);
    }
  };

  // アルバム全曲をキューの末尾に追加（既に追加済みの曲は除外）
  const handleQueueAlbum = (album: Album, albumTracks: Track[]) => {
    const sortedTracks = [...albumTracks].sort((a, b) => {
      const discA = a.disc_number ?? 1;
      const discB = b.disc_number ?? 1;
      if (discA !== discB) return discA - discB;
      const trackA = a.track_number ?? 9999;
      const trackB = b.track_number ?? 9999;
      if (trackA !== trackB) return trackA - trackB;
      return a.title.localeCompare(b.title);
    });

    const existingIds = new Set(queue.map((t) => t.id));
    const items: TrackWithAlbum[] = sortedTracks
      .filter((t) => !existingIds.has(t.id))
      .map((t) => ({
        ...t,
        album_title: album.title,
        album_artist: album.artist,
        cover_url: album.cover_url,
      }));

    if (items.length === 0) {
      showToast(t.toast.alreadyAllQueued);
      return;
    }

    setQueue((prev) => [...prev, ...items]);
    showToast(t.toast.albumTracksAddedToQueue(album.title, items.length));
  };

  // 一致曲すべてをキューにして再生
  const handlePlayAllTracks = (tracks: TrackWithAlbum[]) => {
    if (tracks.length === 0) return;
    setQueue(tracks);
    handlePlayTrackAtIndex(0, tracks);
  };

  // 一致曲すべてをキューの末尾に追加（既に追加済みの曲は除外）
  const handleQueueAllTracks = (tracks: TrackWithAlbum[]) => {
    if (tracks.length === 0) return;
    const existingIds = new Set(queue.map((t) => t.id));
    const items = tracks.filter((t) => !existingIds.has(t.id));

    if (items.length === 0) {
      showToast(t.toast.alreadyAllQueued);
      return;
    }

    setQueue((prev) => [...prev, ...items]);
    showToast(t.toast.tracksAddedToQueue(items.length));
  };



  // アルバム詳細モーダルからトラック選択時（互換用）
  const handleSelectTrackFromAlbum = async (track: Track, album: Album) => {
    handlePlaySingleTrack(track, album);
  };

  const handleOpenAlbumModal = (album: Album) => {
    setModalAlbum(album);
    setModalTrackId(null);
  };

  const handleOpenTrackTagEdit = (track: TrackWithAlbum) => {
    const targetAlbum = library.albums.find((a) => a.id === track.album_id);
    if (targetAlbum) {
      setModalAlbum(targetAlbum);
      setModalTrackId(track.id);
    }
  };

  const handleCloseAlbumModal = () => {
    setModalAlbum(null);
    setModalTrackId(null);
  };

  const handleAlbumUpdated = (updatedAlbum: Album, toastMsg?: string) => {
    setModalAlbum(updatedAlbum);
    setLibrary((prev) => ({
      ...prev,
      albums: prev.albums.map((a) => (a.id === updatedAlbum.id ? updatedAlbum : a)),
    }));
    setQueue((prev) =>
      prev.map((t) =>
        t.album_id === updatedAlbum.id
          ? { ...t, album_title: updatedAlbum.title, cover_url: updatedAlbum.cover_url }
          : t
      )
    );
    setTagTracks((prev) =>
      prev.map((t) =>
        t.album_id === updatedAlbum.id
          ? { ...t, album_title: updatedAlbum.title, cover_url: updatedAlbum.cover_url }
          : t
      )
    );
    if (toastMsg) {
      showToast(toastMsg);
    }
  };

  const handleAlbumMetadataReloaded = async (
    updatedAlbum: Album,
    updatedTracks: Track[],
    toastMsg?: string
  ) => {
    setModalAlbum(updatedAlbum);
    const updatedTrackMap = new Map(updatedTracks.map((tr) => [tr.id, tr]));
    setQueue((prev) =>
      prev.map((tr) => {
        if (tr.album_id !== updatedAlbum.id) return tr;
        const fresh = updatedTrackMap.get(tr.id);
        if (!fresh) return tr;
        return {
          ...fresh,
          album_title: updatedAlbum.title,
          album_artist: updatedAlbum.artist,
          cover_url: updatedAlbum.cover_url,
        };
      })
    );
    await loadLibrary();
    loadPlaylists();
    invalidateTagTracks();
    if (toastMsg) {
      showToast(toastMsg);
    }
  };

  // アルバムのライブラリからの削除
  const handleDeleteAlbum = async (albumId: number) => {
    const targetAlbum = library.albums.find((a) => a.id === albumId);
    const albumTitle = targetAlbum?.title ?? t.common.albumFallback;
    await invoke("delete_album", { albumId });
    await loadLibrary();
    invalidateTagTracks();
    showToast(t.toast.albumDeleted(albumTitle));
  };

  // タグからプレイリストを自動生成して再生
  const handlePlaySelectedTags = async () => {
    if (selectedTags.length === 0) return;
    try {
      const tracks = await invoke<TrackWithAlbum[]>("get_tracks_by_tags", {
        tags: selectedTags,
        matchAll,
      });

      if (tracks.length === 0) {
        alert(t.app.noTracksMatchingTags);
        return;
      }

      setQueue(tracks);
      handlePlayTrackAtIndex(0, tracks);
    } catch (err) {
      console.error("Failed to generate tag playlist", err);
      setIsPlaying(false);
      showPlaybackError(null, err);
    }
  };

  // タグ一致曲をすべてキューに追加（既に追加済みの曲は除外）
  const handleQueueSelectedTags = async () => {
    if (selectedTags.length === 0) return;
    try {
      const tracks = await invoke<TrackWithAlbum[]>("get_tracks_by_tags", {
        tags: selectedTags,
        matchAll,
      });

      if (tracks.length === 0) {
        alert(t.app.noTracksMatchingTags);
        return;
      }

      const existingIds = new Set(queue.map((t) => t.id));
      const items = tracks.filter((t) => !existingIds.has(t.id));

      if (items.length === 0) {
        showToast(t.toast.alreadyAllQueued);
        return;
      }

      setQueue((prev) => [...prev, ...items]);
      showToast(t.toast.tracksAddedToQueue(items.length));
    } catch (err) {
      console.error("Failed to queue tag tracks", err);
      alert(t.app.queueAddError(err));
    }
  };

  // 保存済みプレイリストの再生
  const handlePlaySavedPlaylist = async (playlist: Playlist) => {
    try {
      const tracks = await invoke<TrackWithAlbum[]>("get_playlist_tracks", {
        playlistId: playlist.id,
      });

      if (tracks.length === 0) {
        alert(t.app.playlistEmpty);
        return;
      }

      setQueue(tracks);
      handlePlayTrackAtIndex(0, tracks);
    } catch (err) {
      console.error("Failed to play saved playlist", err);
      setIsPlaying(false);
      showPlaybackError(null, err);
    }
  };

  // プレイリストの保存
  const handleSaveAsPlaylist = async (name: string) => {
    const trackIds = queue.map((t) => t.id);
    await invoke("save_playlist", { name, trackIds });
    await loadPlaylists();
  };

  // プレイリストの削除
  const handleDeletePlaylist = async (playlistId: number) => {
    await invoke("delete_playlist", { playlistId });
    await loadPlaylists();
  };

  // 次の曲
  const handleNext = () => {
    if (queue.length === 0) return;

    if (shuffle && queue.length > 1) {
      let nextIdx = currentIndex;
      while (nextIdx === currentIndex) {
        nextIdx = Math.floor(Math.random() * queue.length);
      }
      handlePlayTrackAtIndex(nextIdx);
      return;
    }

    if (currentIndex < queue.length - 1) {
      handlePlayTrackAtIndex(currentIndex + 1);
    } else if (repeatMode === "all") {
      handlePlayTrackAtIndex(0);
    } else {
      setIsPlaying(false);
    }
  };

  // 前の曲
  const handlePrev = () => {
    if (queue.length === 0) return;
    if (positionSecs > 3) {
      handleSeek(0);
      return;
    }
    if (currentIndex > 0) {
      handlePlayTrackAtIndex(currentIndex - 1);
    } else if (repeatMode === "all") {
      handlePlayTrackAtIndex(queue.length - 1);
    }
  };

  const handleTogglePlay = async () => {
    if (!currentTrack) return;
    try {
      if (isPlaying) {
        await invoke("pause_playback");
        setIsPlaying(false);
      } else {
        const status = await invoke<PlaybackStatus>("get_playback_status");
        if (status.current_file_path === currentTrack.file_path) {
          await invoke("resume_playback");
          setIsPlaying(true);
        } else {
          await handlePlayTrackAtIndex(currentIndex);
        }
      }
    } catch (err) {
      console.error("Toggle play error", err);
      handlePlayTrackAtIndex(currentIndex);
    }
  };

  const handleSeek = async (newSecs: number) => {
    setPositionSecs(newSecs);
    try {
      await invoke("seek_playback", { positionSecs: newSecs });
    } catch (err) {
      console.error("Seek error", err);
    }
  };

  const handleVolumeChange = async (newVol: number) => {
    setVolume(newVol);
    if (isMuted && newVol > 0) setIsMuted(false);
    try {
      await invoke("set_playback_volume", { volume: newVol });
    } catch (err) {
      console.error("Volume error", err);
    }
  };

  const handleToggleMute = async () => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    try {
      await invoke("set_playback_volume", { volume: nextMuted ? 0 : volume });
    } catch (err) {
      console.error("Mute toggle error", err);
    }
  };

  const handleCycleRepeat = () => {
    setRepeatMode((prev) => (prev === "off" ? "all" : prev === "all" ? "one" : "off"));
  };

  const handleReorderQueue = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= queue.length ||
      toIndex >= queue.length
    ) {
      return;
    }

    setQueue((prev) => {
      const updated = [...prev];
      const [moved] = updated.splice(fromIndex, 1);
      updated.splice(toIndex, 0, moved);
      return updated;
    });

    setCurrentIndex((prev) => {
      if (prev < 0) return prev;
      if (prev === fromIndex) {
        return toIndex;
      }
      if (fromIndex < prev && toIndex >= prev) {
        return prev - 1;
      }
      if (fromIndex > prev && toIndex <= prev) {
        return prev + 1;
      }
      return prev;
    });
  };

  const handleToggleTag = (tagName: string) => {
    setSelectedTags((prev) =>
      prev.includes(tagName) ? prev.filter((t) => t !== tagName) : [...prev, tagName]
    );
  };

  const handleClearTags = () => {
    setSelectedTags([]);
  };

  // アルバム一覧のソート順
  const [albumSortOrder, setAlbumSortOrder] = useState<AlbumSortOrder>(() => {
    const saved = localStorage.getItem("tagPlayer_albumSortOrder");
    if (
      saved === "artist-title-year" ||
      saved === "artist-year-title" ||
      saved === "year-artist-title" ||
      saved === "genre-artist-title-year" ||
      saved === "genre-artist-year-title" ||
      saved === "genre-year-artist-title"
    ) {
      return saved;
    }
    return "artist-title-year";
  });

  // 既存のタグに加えて、リリース年（1950〜1959等）から10年刻みの年代タグ（1950s等）を自動生成
  // アルバム等に直接付与された「n0s」タグが既存タグにある場合は、自動生成された「n0s」タグに統合し単独表示しない
  const allTags = useMemo(() => {
    const decadeTags = generateDecadeTags(library.albums, library.tags);
    const decadeTagNames = new Set(decadeTags.map((t) => t.name.trim().toLowerCase()));
    const filteredLibraryTags = library.tags.filter(
      (t) => !isDecadeTag(t.name) && !decadeTagNames.has(t.name.trim().toLowerCase())
    );
    return [...filteredLibraryTags, ...decadeTags];
  }, [library.albums, library.tags]);

  // アルバム一覧の絞り込み（タグ選択 ＆ アルバム検索: タイトルとタグ）
  const filteredAlbums = useMemo(() => {
    const query = albumSearchQuery.trim().toLowerCase();
    const queryTerms = query ? query.split(/\s+/).filter(Boolean) : [];

    return library.albums.filter((album) => {
      // タグ選択による絞り込み（年代タグ含む）
      if (selectedTags.length > 0) {
        const matchesTags = matchAll
          ? selectedTags.every((tag) => albumMatchesTag(album, tag))
          : selectedTags.some((tag) => albumMatchesTag(album, tag));
        if (!matchesTags) return false;
      }

      // アルバム検索による絞り込み（タイトルとタグ）
      if (queryTerms.length > 0) {
        const titleLower = album.title.toLowerCase();
        const tagsLower = album.tags.map((t) => t.toLowerCase());

        const matchesAllTerms = queryTerms.every((term) => {
          return titleLower.includes(term) || tagsLower.some((t) => t.includes(term));
        });
        if (!matchesAllTerms) return false;
      }

      return true;
    });
  }, [library.albums, selectedTags, matchAll, albumSearchQuery]);

  // タグ名 -> カテゴリのマップ
  const tagCategoryMap = useMemo(() => {
    const map = new Map<string, TagCategory>();
    for (const tag of allTags) {
      map.set(tag.name.toLowerCase(), tag.category);
    }
    return map;
  }, [allTags]);

  // アルバム一覧のソート処理
  const sortedAlbums = useMemo(() => {
    const compareText = (a: string | undefined | null, b: string | undefined | null) => {
      const sA = (a ?? "").trim();
      const sB = (b ?? "").trim();
      if (!sA && !sB) return 0;
      if (!sA) return 1;
      if (!sB) return -1;
      return sA.localeCompare(sB, "ja", { sensitivity: "base" });
    };

    const getAlbumReleaseYear = (album: Album): number | null => {
      const primarySet = new Set((album.primary_tags ?? []).map((t) => t.toLowerCase()));

      // 1. primaryタグの中から release_year カテゴリのタグを探す
      for (const tag of album.tags) {
        const lower = tag.toLowerCase();
        if (primarySet.has(lower)) {
          const cat = tagCategoryMap.get(lower);
          if (cat === "release_year") {
            const parsed = parseInt(tag.trim(), 10);
            if (!isNaN(parsed) && parsed > 0) {
              return parsed;
            }
          }
        }
      }

      // 2. primaryタグの中で4桁の年（1000〜2999）としてパースできるものがあればそれを使用
      for (const tag of album.tags) {
        const lower = tag.toLowerCase();
        if (primarySet.has(lower)) {
          const parsed = parseInt(tag.trim(), 10);
          if (!isNaN(parsed) && parsed >= 1000 && parsed <= 2999) {
            return parsed;
          }
        }
      }

      // 3. Primaryタグに見つからない場合は、フォールバックとして album.release_year を使用
      if (album.release_year && album.release_year > 0) {
        return album.release_year;
      }

      return null;
    };

    const compareYear = (aYear: number | null, bYear: number | null) => {
      const yA = aYear ?? 9999;
      const yB = bYear ?? 9999;
      return yA - yB;
    };

    const getAlbumArtist = (album: Album): string => {
      const primarySet = new Set((album.primary_tags ?? []).map((t) => t.toLowerCase()));
      for (const tag of album.tags) {
        if (primarySet.has(tag.toLowerCase())) {
          const cat = tagCategoryMap.get(tag.toLowerCase());
          if (cat === "artist") {
            return tag;
          }
        }
      }
      return album.artist || "";
    };

    return [...filteredAlbums].sort((a, b) => {
      const cmpArtist = compareArtistText(getAlbumArtist(a), getAlbumArtist(b), ignoreLeadingThe);
      const cmpTitle = compareText(a.title, b.title);
      const cmpYear = compareYear(getAlbumReleaseYear(a), getAlbumReleaseYear(b));
      const cmpGenre = compareText(a.genre, b.genre);

      switch (albumSortOrder) {
        case "artist-title-year":
          return cmpArtist || cmpTitle || cmpYear;
        case "artist-year-title":
          return cmpArtist || cmpYear || cmpTitle;
        case "year-artist-title":
          return cmpYear || cmpArtist || cmpTitle;
        case "genre-artist-title-year":
          return cmpGenre || cmpArtist || cmpTitle || cmpYear;
        case "genre-artist-year-title":
          return cmpGenre || cmpArtist || cmpYear || cmpTitle;
        case "genre-year-artist-title":
          return cmpGenre || cmpYear || cmpArtist || cmpTitle;
        default:
          return 0;
      }
    });
  }, [filteredAlbums, albumSortOrder, tagCategoryMap, ignoreLeadingThe]);

  // 曲一覧のソート順
  const [trackSortOrder, setTrackSortOrder] = useState<TrackSortOrder>(() => {
    const saved = localStorage.getItem("tagPlayer_trackSortOrder");
    if (saved === "artist-album-disc-track" || saved === "title") {
      return saved;
    }
    return "artist-album-disc-track";
  });

  // 曲一覧の絞り込み（曲検索: 曲タイトルとタグ）
  const filteredTagTracks = useMemo(() => {
    const query = trackSearchQuery.trim().toLowerCase();
    const queryTerms = query ? query.split(/\s+/).filter(Boolean) : [];

    if (queryTerms.length === 0) {
      return tagTracks;
    }

    return tagTracks.filter((track) => {
      const titleLower = track.title.toLowerCase();
      const tagsLower = (track.tags || []).map((t) => t.toLowerCase());

      return queryTerms.every((term) => {
        return titleLower.includes(term) || tagsLower.some((t) => t.includes(term));
      });
    });
  }, [tagTracks, trackSearchQuery]);

  // 曲一覧のソート処理
  const sortedTagTracks = useMemo(() => {
    const compareText = (a: string | undefined | null, b: string | undefined | null) => {
      const sA = (a ?? "").trim();
      const sB = (b ?? "").trim();
      if (!sA && !sB) return 0;
      if (!sA) return 1;
      if (!sB) return -1;
      return sA.localeCompare(sB, "ja", { sensitivity: "base" });
    };

    return [...filteredTagTracks].sort((a, b) => {
      if (trackSortOrder === "title") {
        const cmpTitle = compareText(a.title, b.title);
        if (cmpTitle !== 0) return cmpTitle;
        const artistA = a.artist || a.album_artist;
        const artistB = b.artist || b.album_artist;
        return compareArtistText(artistA, artistB, ignoreLeadingThe);
      }

      // "artist-album-disc-track": アーティスト > アルバムタイトル > ディスク > トラック
      const artistA = a.artist || a.album_artist;
      const artistB = b.artist || b.album_artist;
      const cmpArtist = compareArtistText(artistA, artistB, ignoreLeadingThe);
      if (cmpArtist !== 0) return cmpArtist;

      const cmpAlbum = compareText(a.album_title, b.album_title);
      if (cmpAlbum !== 0) return cmpAlbum;

      const discA = a.disc_number ?? 1;
      const discB = b.disc_number ?? 1;
      if (discA !== discB) return discA - discB;

      const trackA = a.track_number ?? 1;
      const trackB = b.track_number ?? 1;
      if (trackA !== trackB) return trackA - trackB;

      return compareText(a.title, b.title);
    });
  }, [filteredTagTracks, trackSortOrder, ignoreLeadingThe]);

  const formatTime = (secs: number) => {
    const safeSecs = Math.max(0, Math.floor(secs));
    const m = Math.floor(safeSecs / 60);
    const s = safeSecs % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
  };

  const coverSrc = currentTrack?.cover_url
    ? convertFileSrc(currentTrack.cover_url)
    : null;

  return (
    <div className="flex h-screen w-screen flex-col bg-zinc-950 text-zinc-100 overflow-hidden select-none">
      {/* Top Header */}
      <header className="flex h-12 items-center justify-between border-b border-zinc-800/80 px-4 bg-zinc-900/50 backdrop-blur z-20">
        <div className="flex items-center">
          <button
            onClick={() => setIsQueueOpen(!isQueueOpen)}
            className={`flex w-[calc(18rem-1rem)] items-center justify-between rounded-lg px-3.5 py-2 text-xs font-medium text-white transition active:scale-95 cursor-pointer shadow-sm ${isQueueOpen
                ? "bg-indigo-500 ring-1 ring-indigo-300/40"
                : "bg-indigo-600/90 hover:bg-indigo-500"
              }`}
            title={t.app.queueButtonTip}
          >
            <div className="flex items-center gap-2">
              <ListMusic className="h-3.5 w-3.5" />
              <span>{t.app.queueButton}</span>
            </div>
            <span className="rounded-full bg-black/25 px-1.5 py-0.5 text-[10px] font-mono leading-none">
              {queue.length}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-3">
          {loading && (
            <div className="flex items-center gap-2 text-xs text-indigo-400">
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              <span>{loadingMessage}</span>
            </div>
          )}
          <button
            onClick={handleOpenDirectory}
            disabled={loading}
            className="flex items-center gap-2 rounded-lg bg-indigo-600/90 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-indigo-500 active:scale-95 disabled:opacity-50 cursor-pointer shadow-sm"
          >
            <DatabasePlus className="h-3.5 w-3.5" />
            {t.app.registerButton}
          </button>
          <button
            onClick={() => setIsSettingsOpen(true)}
            className="flex items-center justify-center p-2 rounded-lg bg-zinc-800/80 hover:bg-zinc-700/80 text-zinc-300 hover:text-white transition active:scale-95 cursor-pointer shadow-sm border border-zinc-700/60"
            title={t.settings.openSettingsTip}
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* Main Body */}
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar */}
        <TagSidebar
          tags={allTags}
          viewMode={viewMode}
          selectedTags={selectedTags}
          matchAll={matchAll}
          onToggleMatchMode={() => setMatchAll(!matchAll)}
          onToggleTag={handleToggleTag}
          onClearTags={handleClearTags}
          onPlaySelectedTags={handlePlaySelectedTags}
          onQueueSelectedTags={handleQueueSelectedTags}
          playlists={playlists}
          onPlayPlaylist={handlePlaySavedPlaylist}
          onDeletePlaylist={handleDeletePlaylist}
          ignoreLeadingThe={ignoreLeadingThe}
        />

        {/* Content Area */}
        <main className="flex-1 overflow-y-auto bg-gradient-to-b from-zinc-900/20 to-zinc-950 flex flex-col">
          {/* View Mode Switcher & Filter Info (Sticky Header) */}
          <div className="sticky top-0 z-10 px-6 py-3 border-b border-zinc-800/80 bg-zinc-950/85 backdrop-blur-md flex items-center justify-between gap-4 flex-wrap shadow-xs">
            <div className="flex items-center gap-3 flex-wrap">
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleSwitchViewMode("albums")}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer flex items-center gap-1.5 ${viewMode === "albums"
                    ? "bg-zinc-800 text-zinc-100 shadow-sm border border-zinc-700/60"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60"
                    }`}
                >
                  <Disc3 className="h-3.5 w-3.5" />
                  <span>{t.app.albumsTab}</span>
                  {viewMode === "albums" && (
                    <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full border border-zinc-600 bg-zinc-900/80 text-zinc-200 text-[10px] font-mono font-medium leading-none">
                      {sortedAlbums.length}
                    </span>
                  )}
                </button>

                <button
                  onClick={() => handleSwitchViewMode("tracks")}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer flex items-center gap-1.5 ${viewMode === "tracks"
                    ? "bg-zinc-800 text-zinc-100 shadow-sm border border-zinc-700/60"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60"
                    }`}
                >
                  <Music2 className="h-3.5 w-3.5" />
                  <span>{t.app.tracksTab}</span>
                  {viewMode === "tracks" && (
                    <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full border border-zinc-600 bg-zinc-900/80 text-zinc-200 text-[10px] font-mono font-medium leading-none">
                      {sortedTagTracks.length}
                    </span>
                  )}
                </button>
              </div>

              {/* アルバム並び順セレクタ (アルバムタブ選択時のみ表示) */}
              {viewMode === "albums" && (
                <div className="flex items-center gap-1.5 text-xs text-zinc-400 border-l border-zinc-800 pl-3">
                  <ArrowUpDown className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                  <span className="text-[11px] text-zinc-400">{t.common.order}</span>
                  <AlbumSortSelect
                    value={albumSortOrder}
                    onChange={(next) => {
                      setAlbumSortOrder(next);
                      try {
                        localStorage.setItem("tagPlayer_albumSortOrder", next);
                      } catch { }
                    }}
                  />
                </div>
              )}

              {/* 曲並び順セレクタ (曲タブ選択時のみ表示) */}
              {viewMode === "tracks" && (
                <div className="flex items-center gap-1.5 text-xs text-zinc-400 border-l border-zinc-800 pl-3">
                  <ArrowUpDown className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                  <span className="text-[11px] text-zinc-400">{t.common.order}</span>
                  <TrackSortSelect
                    value={trackSortOrder}
                    onChange={(next) => {
                      setTrackSortOrder(next);
                      try {
                        localStorage.setItem("tagPlayer_trackSortOrder", next);
                      } catch { }
                    }}
                  />
                </div>
              )}

              {/* アルバム検索フォーム (アルバムタブ選択時のみ表示) */}
              {viewMode === "albums" && (
                <div className="relative flex items-center w-48 sm:w-60 border-l border-zinc-800 pl-3">
                  <div className="relative w-full flex items-center">
                    <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-zinc-400 pointer-events-none" />
                    <input
                      type="text"
                      value={albumSearchQuery}
                      onChange={(e) => setAlbumSearchQuery(e.target.value)}
                      placeholder={t.app.albumSearchPlaceholder}
                      className="w-full rounded-lg bg-zinc-950/70 border border-zinc-700 hover:border-zinc-600 pl-8 pr-8 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 focus:outline-none transition shadow-inner"
                    />
                    {albumSearchQuery && (
                      <button
                        type="button"
                        onClick={() => setAlbumSearchQuery("")}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200 p-0.5 rounded hover:bg-zinc-800/60 transition cursor-pointer"
                        title={t.app.clearSearchTip}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* 曲検索フォーム (曲タブ選択時のみ表示) */}
              {viewMode === "tracks" && (
                <div className="relative flex items-center w-48 sm:w-60 border-l border-zinc-800 pl-3">
                  <div className="relative w-full flex items-center">
                    <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-zinc-400 pointer-events-none" />
                    <input
                      type="text"
                      value={trackSearchQuery}
                      onChange={(e) => setTrackSearchQuery(e.target.value)}
                      placeholder={t.app.trackSearchPlaceholder}
                      className="w-full rounded-lg bg-zinc-950/70 border border-zinc-700 hover:border-zinc-600 pl-8 pr-8 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 focus:outline-none transition shadow-inner"
                    />
                    {trackSearchQuery && (
                      <button
                        type="button"
                        onClick={() => setTrackSearchQuery("")}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200 p-0.5 rounded hover:bg-zinc-800/60 transition cursor-pointer"
                        title={t.app.clearSearchTip}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {selectedTags.length > 0 && (
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <span>{t.app.selectedTagsPrefix}</span>
                <div className="flex items-center gap-1 flex-wrap">
                  {selectedTags.map((tag) => {
                    const tagItem = allTags.find((item) => item.name === tag);
                    const category = tagItem?.category || (isDecadeTag(tag) ? "release_year" : "other");
                    return (
                      <span
                        key={tag}
                        onClick={() => handleToggleTag(tag)}
                        className="px-2 py-0.5 rounded-full bg-zinc-900/80 border border-zinc-700/60 text-zinc-200 text-[10px] cursor-pointer hover:bg-zinc-800 transition flex items-center gap-1.5"
                        title={t.app.removeTagTip}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full shrink-0 ${categoryDotClasses[category]}`}
                        />
                        <span>{tag}</span>
                        <span className="text-[9px] text-zinc-400 hover:text-red-400">×</span>
                      </span>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="p-6 flex-1 flex flex-col gap-4">
            {viewMode === "albums" ? (
              <AlbumGrid
                albums={sortedAlbums}
                searchQuery={albumSearchQuery}
                selectedTags={selectedTags}
                availableTags={allTags}
                currentPlayingTrackId={currentTrack?.id}
                isPlaying={isPlaying}
                onOpenAlbumModal={handleOpenAlbumModal}
                onPlayAlbum={handlePlayAlbum}
                onQueueAlbum={handleQueueAlbum}
                onToggleTag={handleToggleTag}
                ignoreLeadingThe={ignoreLeadingThe}
              />
            ) : (
              <TrackList
                tracks={sortedTagTracks}
                searchQuery={trackSearchQuery}
                selectedTags={selectedTags}
                availableTags={allTags}
                queue={queue}
                loading={loadingTagTracks}
                currentPlayingTrackId={currentTrack?.id}
                isPlaying={isPlaying}
                onPlayTrack={handlePlaySingleTrack}
                onQueueTrack={handleQueueSingleTrack}
                onPlayAll={handlePlayAllTracks}
                onQueueAll={handleQueueAllTracks}
                onToggleTag={handleToggleTag}
                onEditTrackTags={handleOpenTrackTagEdit}
              />
            )}
          </div>
        </main>
      </div>

      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-24 left-1/2 transform -translate-x-1/2 bg-indigo-600/95 border border-indigo-400/40 text-white text-xs px-4 py-2 rounded-full shadow-2xl z-50 flex items-center gap-2 backdrop-blur-md animate-in fade-in slide-in-from-bottom-2 duration-150">
          <Check className="h-3.5 w-3.5 shrink-0" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Album Detail / Tag Edit Modal */}
      <AlbumDetailModal
        album={modalAlbum}
        initialEditingTrackId={modalTrackId}
        availableTags={library.tags}
        queue={queue}
        currentPlayingTrackId={currentTrack?.id}
        isPlaying={isPlaying}
        onClose={handleCloseAlbumModal}
        onSelectTrack={handleSelectTrackFromAlbum}
        onPlayTrack={handlePlaySingleTrack}
        onQueueTrack={handleQueueSingleTrack}
        onPlayAlbum={handlePlayAlbum}
        onQueueAlbum={handleQueueAlbum}
        onDeleteAlbum={handleDeleteAlbum}
        onAlbumUpdated={handleAlbumUpdated}
        onAlbumMetadataReloaded={handleAlbumMetadataReloaded}
        onTagsChanged={() => {
          loadLibrary();
          invalidateTagTracks();
        }}
        ignoreLeadingThe={ignoreLeadingThe}
      />

      {/* Playback Queue Modal */}
      <QueueModal
        isOpen={isQueueOpen}
        onClose={() => setIsQueueOpen(false)}
        queue={queue}
        currentIndex={currentIndex}
        onPlayTrackAtIndex={handlePlayTrackAtIndex}
        onRemoveTrack={(idx) => {
          setQueue((prev) => prev.filter((_, i) => i !== idx));
          if (idx < currentIndex) {
            setCurrentIndex((prev) => prev - 1);
          }
        }}
        onClearQueue={() => {
          setQueue([]);
          setCurrentIndex(-1);
          setIsPlaying(false);
          invoke("pause_playback");
        }}
        onSaveAsPlaylist={handleSaveAsPlaylist}
        onReorderQueue={handleReorderQueue}
        isPlaying={isPlaying}
      />

      {/* Settings Modal */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        ignoreLeadingThe={ignoreLeadingThe}
        onSaveIgnoreLeadingThe={setIgnoreLeadingThe}
      />

      {/* Playback Error Modal */}
      <PlaybackErrorModal
        isOpen={playbackError !== null}
        onClose={() => setPlaybackError(null)}
        error={playbackError}
      />

      {/* Bottom Player Controls */}
      <footer className="h-20 border-t border-zinc-800 bg-zinc-900/90 px-4 flex items-center justify-between backdrop-blur z-20 shadow-2xl">
        {/* Track Info */}
        <div className="flex items-center gap-3 w-1/4 min-w-0">
          <div className="h-12 w-12 rounded-lg bg-zinc-800 border border-zinc-700/60 flex items-center justify-center text-zinc-400 shrink-0 overflow-hidden shadow-inner">
            {coverSrc ? (
              <img src={coverSrc} alt="" className="h-full w-full object-cover" />
            ) : (
              <Music2 className="h-5 w-5 text-zinc-500" />
            )}
          </div>
          <div className="flex flex-col overflow-hidden min-w-0 flex-1">
            <span className="text-xs font-semibold text-zinc-200 truncate">
              {currentTrack?.title ?? t.player.noTrackSelected}
            </span>
            <span className="text-[11px] text-zinc-400 truncate mt-0.5">
              {currentTrack
                ? currentTrack.artist || currentTrack.album_artist || ""
                : "\u00A0"}
            </span>
          </div>

          {currentTrack && queue.length > 0 && currentIndex >= 0 && (
            <span
              className="inline-flex items-center px-2 py-0.5 rounded-full border border-zinc-700/70 bg-zinc-950/60 text-[10px] font-mono text-zinc-400 shrink-0 select-none shadow-xs"
              title={`${currentIndex + 1} / ${queue.length}`}
            >
              {`${currentIndex + 1} / ${queue.length}`}
            </span>
          )}
        </div>

        {/* Controls & Seek Bar */}
        <div className="flex flex-col items-center gap-1.5 flex-1 max-w-lg">
          <div className="flex items-center gap-4">
            {/* Shuffle Button */}
            <button
              onClick={() => setShuffle(!shuffle)}
              className={`p-1 rounded transition cursor-pointer ${shuffle ? "text-indigo-400" : "text-zinc-500 hover:text-zinc-300"
                }`}
              title={shuffle ? t.player.shuffleOn : t.player.shuffleOff}
            >
              <Shuffle className="h-3.5 w-3.5" />
            </button>

            {/* Prev Track */}
            <button
              onClick={handlePrev}
              disabled={!currentTrack}
              className="text-zinc-400 hover:text-zinc-200 transition cursor-pointer disabled:opacity-30"
              title={t.player.prevTrack}
            >
              <SkipBack className="h-4 w-4" />
            </button>

            {/* Play/Pause */}
            <button
              onClick={handleTogglePlay}
              disabled={!currentTrack}
              className="h-9 w-9 rounded-full bg-zinc-100 text-zinc-950 flex items-center justify-center hover:bg-white active:scale-95 transition shadow cursor-pointer disabled:opacity-30"
              title={isPlaying ? t.player.pause : t.player.play}
            >
              {isPlaying ? (
                <Pause className="h-4 w-4 fill-current" />
              ) : (
                <Play className="h-4 w-4 fill-current ml-0.5" />
              )}
            </button>

            {/* Next Track */}
            <button
              onClick={handleNext}
              disabled={!currentTrack}
              className="text-zinc-400 hover:text-zinc-200 transition cursor-pointer disabled:opacity-30"
              title={t.player.nextTrack}
            >
              <SkipForward className="h-4 w-4" />
            </button>

            {/* Repeat Button */}
            <button
              onClick={handleCycleRepeat}
              className={`p-1 rounded transition cursor-pointer ${repeatMode !== "off" ? "text-indigo-400" : "text-zinc-500 hover:text-zinc-300"
                }`}
              title={
                repeatMode === "off"
                  ? t.player.repeatOff
                  : repeatMode === "all"
                    ? t.player.repeatAll
                    : t.player.repeatOne
              }
            >
              {repeatMode === "one" ? (
                <Repeat1 className="h-3.5 w-3.5" />
              ) : (
                <Repeat className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          {/* Seek Bar */}
          <div className="w-full flex items-center gap-2 text-[10px] text-zinc-400 font-mono">
            <span className="w-8 text-right">{formatTime(positionSecs)}</span>
            <input
              type="range"
              min={0}
              max={durationSecs || 100}
              step={0.1}
              value={positionSecs}
              disabled={!currentTrack}
              onMouseDown={() => {
                isSeeking.current = true;
              }}
              onTouchStart={() => {
                isSeeking.current = true;
              }}
              onChange={(e) => {
                setPositionSecs(parseFloat(e.target.value));
              }}
              onMouseUp={(e) => {
                isSeeking.current = false;
                handleSeek(parseFloat((e.target as HTMLInputElement).value));
              }}
              onTouchEnd={(e) => {
                isSeeking.current = false;
                handleSeek(parseFloat((e.target as HTMLInputElement).value));
              }}
              className="h-1 flex-1 bg-zinc-800 rounded-full appearance-none cursor-pointer accent-indigo-500 disabled:opacity-30 hover:h-1.5 transition-all"
            />
            <span className="w-8">{formatTime(durationSecs)}</span>
          </div>
        </div>

        {/* Volume Control */}
        <div className="flex items-center justify-end gap-3 w-1/4">
          <div className="flex items-center gap-2">
            <button
              onClick={handleToggleMute}
              className="text-zinc-400 hover:text-zinc-200 transition cursor-pointer"
              title={isMuted ? t.player.unmute : t.player.mute}
            >
              {isMuted || volume === 0 ? (
                <VolumeX className="h-4 w-4 text-zinc-500" />
              ) : (
                <Volume2 className="h-4 w-4" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={isMuted ? 0 : volume}
              onChange={(e) => handleVolumeChange(parseFloat(e.target.value))}
              className="w-20 h-1 bg-zinc-800 rounded-full appearance-none cursor-pointer accent-indigo-400 hover:h-1.5 transition-all"
              title={t.player.volumeTip(Math.round((isMuted ? 0 : volume) * 100))}
            />
          </div>
        </div>
      </footer>
    </div>
  );
}

export default App;
