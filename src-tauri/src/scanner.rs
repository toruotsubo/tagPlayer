use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use lofty::file::{AudioFile, TaggedFileExt};
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey};
use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::db::{
    cleanup_unused_tags, get_album, get_album_tracks, get_all_albums, get_all_tags,
    get_or_create_tag_with_category,
};
use crate::models::{LibraryData, RawTrackMeta, ReloadAlbumResult};

const SUPPORTED_EXTENSIONS: &[&str] = &["mp3", "flac", "m4a", "wma", "wav", "ogg", "aac"];

pub fn is_supported_audio(path: &Path) -> bool {
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        SUPPORTED_EXTENSIONS.iter().any(|&s| s.eq_ignore_ascii_case(ext))
    } else {
        false
    }
}

pub fn find_folder_cover(dir: &Path) -> Option<(Vec<u8>, Option<String>)> {
    if !dir.is_dir() {
        return None;
    }

    let entries = fs::read_dir(dir).ok()?;
    let mut image_files: Vec<(PathBuf, u64)> = Vec::new();

    for entry in entries.flatten() {
        if let Ok(ft) = entry.file_type() {
            if ft.is_file() {
                let path = entry.path();
                let is_img = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| {
                        let lower = e.to_ascii_lowercase();
                        lower == "jpg"
                            || lower == "jpeg"
                            || lower == "png"
                            || lower == "webp"
                            || lower == "avif"
                    })
                    .unwrap_or(false);

                if is_img {
                    let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    image_files.push((path, size));
                }
            }
        }
    }

    if image_files.is_empty() {
        return None;
    }

    // Windows Media Player 等が生成する 1KB〜2KB 程度のダミー・プレースホルダー画像（真っ黒な Folder.jpg など）を判定
    let has_larger_images = image_files.iter().any(|(_, size)| *size > 2048);

    fn calculate_score(path: &Path, size: u64, has_larger_images: bool) -> (i32, u64) {
        let name = path
            .file_name()
            .and_then(|f| f.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let stem = path
            .file_stem()
            .and_then(|f| f.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        // 2KB以下の画像で、他に大きな画像がある場合はダミー/破損画像の可能性が極めて高いため優先度を最低に
        if size <= 2048 && has_larger_images {
            return (-100, size);
        }

        let base_score = if stem == "cover" {
            100
        } else if stem == "folder" {
            // folder.jpg でも 2KB 以下なら低スコア、10KB超の正常な画像なら高スコア
            if size > 10240 {
                95
            } else if size > 2048 {
                80
            } else {
                -50
            }
        } else if stem.starts_with("albumart") && stem.ends_with("large") {
            90
        } else if name.starts_with("front") {
            85
        } else if name.starts_with("albumart") && !name.contains("small") {
            70
        } else if name.contains("small") {
            30
        } else {
            50
        };

        (base_score, size)
    }

    // スコア降順（スコアが同じならファイルサイズが大きい順＝高画質優先）でソート
    image_files.sort_by(|(p1, s1), (p2, s2)| {
        let score1 = calculate_score(p1, *s1, has_larger_images);
        let score2 = calculate_score(p2, *s2, has_larger_images);
        score2.cmp(&score1)
    });

    for (best_path, _) in image_files {
        if let Ok(data) = fs::read(&best_path) {
            let mime = match best_path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .as_deref()
            {
                Some("png") => Some("image/png".to_string()),
                Some("webp") => Some("image/webp".to_string()),
                Some("avif") => Some("image/avif".to_string()),
                _ => Some("image/jpeg".to_string()),
            };
            return Some((data, mime));
        }
    }

    None
}

pub fn parse_disc_from_string(s: &str) -> Option<u32> {
    let lower = s.to_ascii_lowercase();

    // 1. "disc", "disk", "cd", "vol.", "volume" などのキーワード探索
    // [Disc 1], (Disc 2), Disc 1, CD1, [CD 2], Volume 3 などに対応
    let keywords = ["disc", "disk", "cd", "vol.", "volume"];

    for kw in &keywords {
        let mut search_from = 0;
        while let Some(pos) = lower[search_from..].find(kw) {
            let actual_pos = search_from + pos;
            let after_kw = &lower[actual_pos + kw.len()..];

            // 直前が英数字でないこと（単語境界の確認。例: "discover", "acid" などを除外）
            let prev_char = if actual_pos > 0 {
                lower[..actual_pos].chars().last()
            } else {
                None
            };
            let is_word_boundary = prev_char.map(|c| !c.is_ascii_alphanumeric()).unwrap_or(true);

            if is_word_boundary {
                // after_kw の先頭にある空白や記号（-, _, ., :, 空白）をスキップ
                let trimmed = after_kw.trim_start_matches(|c: char| c == ' ' || c == '-' || c == '_' || c == '.' || c == ':');
                // 先頭の連続する数字を取得
                let digits: String = trimmed.chars().take_while(|c| c.is_ascii_digit()).collect();
                if !digits.is_empty() {
                    if let Ok(num) = digits.parse::<u32>() {
                        if num > 0 && num < 100 {
                            // 数字の直後が英字でないこと（例: "cd100mb" などを除外）
                            let next_char = trimmed[digits.len()..].chars().next();
                            let is_end_boundary = next_char.map(|c| !c.is_ascii_alphabetic()).unwrap_or(true);
                            if is_end_boundary {
                                return Some(num);
                            }
                        }
                    }
                }
            }

            search_from = actual_pos + kw.len();
        }
    }

    // 2. "side a", "side b", "side 1", "side 2" 等
    if let Some(pos) = lower.find("side") {
        let prev_char = if pos > 0 { lower[..pos].chars().last() } else { None };
        if prev_char.map(|c| !c.is_ascii_alphanumeric()).unwrap_or(true) {
            let after = lower[pos + 4..].trim_start_matches(|c: char| c == ' ' || c == '-' || c == '_');
            if let Some(c) = after.chars().next() {
                match c {
                    'a' | '1' => return Some(1),
                    'b' | '2' => return Some(2),
                    'c' | '3' => return Some(3),
                    'd' | '4' => return Some(4),
                    _ => {}
                }
            }
        }
    }

    None
}

pub fn is_disc_folder_name(name: &str) -> bool {
    parse_disc_from_string(name).is_some()
}

pub fn parse_disc_from_filename(stem: &str) -> Option<u32> {
    let lower = stem.trim().to_ascii_lowercase();

    // 1. "cd1-01", "disc2-05", "d1_01", "cd02 01" 等
    for prefix in &["disc", "disk", "cd", "d"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            let trimmed = rest.trim_matches(|c: char| c == ' ' || c == '-' || c == '_');
            if let Some(idx) = trimmed.find(|c: char| c == '-' || c == '.' || c == '_' || c == ' ') {
                let disc_part = &trimmed[..idx];
                if let Ok(num) = disc_part.parse::<u32>() {
                    if num > 0 && num < 50 {
                        return Some(num);
                    }
                }
            }
        }
    }

    // 2. "1-01 ...", "2-05 ...", "01-02 ...", "1.01 ...", "1_01 ..."
    let parts: Vec<&str> = stem.split(&['-', '_', '.'][..]).collect();
    if parts.len() >= 2 {
        let p0 = parts[0].trim();
        let p1 = parts[1].trim();
        if let Ok(d) = p0.parse::<u32>() {
            if d > 0 && d < 20 {
                let has_track_digit = p1.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false);
                if has_track_digit {
                    return Some(d);
                }
            }
        }
    }

    None
}

pub fn extract_disc_from_path(path: &Path) -> Option<u32> {
    // 1. 親ディレクトリ名
    if let Some(parent) = path.parent().and_then(|p| p.file_name()).and_then(|f| f.to_str()) {
        if let Some(d) = parse_disc_from_string(parent) {
            return Some(d);
        }
    }
    // 2. 親の親ディレクトリ名 (例: Album/Disc 1/Sub/file.mp3 などの場合)
    if let Some(grandparent) = path.parent().and_then(|p| p.parent()).and_then(|p| p.file_name()).and_then(|f| f.to_str()) {
        if let Some(d) = parse_disc_from_string(grandparent) {
            return Some(d);
        }
    }
    // 3. ファイル名
    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
        if let Some(d) = parse_disc_from_string(stem).or_else(|| parse_disc_from_filename(stem)) {
            return Some(d);
        }
    }
    None
}

pub fn extract_track_from_path(path: &Path) -> Option<u32> {
    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
        let stem = stem.trim();
        let parts: Vec<&str> = stem.split(&['-', '_', '.'][..]).collect();
        if parts.len() >= 2 {
            let p0 = parts[0].trim();
            let p1 = parts[1].trim();
            if let Ok(_) = p0.parse::<u32>() {
                let track_digits: String = p1.chars().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(t) = track_digits.parse::<u32>() {
                    if t > 0 && t < 1000 {
                        return Some(t);
                    }
                }
            }
        }

        let leading_digits: String = stem.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !leading_digits.is_empty() {
            if let Ok(t) = leading_digits.parse::<u32>() {
                if t > 0 && t < 1000 {
                    return Some(t);
                }
            }
        }
    }
    None
}

fn read_track_metadata_lofty(path: &Path) -> Option<RawTrackMeta> {
    let tagged_file = Probe::open(path).ok()?.read().ok()?;
    let tag = tagged_file.primary_tag().or_else(|| tagged_file.first_tag());
    let properties = tagged_file.properties();

    let file_path = path.to_string_lossy().to_string();
    let file_stem = path.file_stem()?.to_string_lossy().to_string();

    let title = tag
        .and_then(|t| t.get_string(&ItemKey::TrackTitle))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| file_stem.clone());

    let parent_name = path
        .parent()
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    let grandparent_name = path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    let great_grandparent_name = path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    let (fallback_album, fallback_artist) = if let Some(ref pn) = parent_name {
        if is_disc_folder_name(pn) {
            (grandparent_name.clone(), great_grandparent_name)
        } else {
            (parent_name.clone(), grandparent_name.clone())
        }
    } else {
        (None, None)
    };

    let album_title = tag
        .and_then(|t| t.get_string(&ItemKey::AlbumTitle))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or(fallback_album)
        .unwrap_or_else(|| "Unknown Album".to_string());

    let track_artist = tag
        .and_then(|t| t.get_string(&ItemKey::TrackArtist))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let album_artist = tag
        .and_then(|t| t.get_string(&ItemKey::AlbumArtist))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| track_artist.clone())
        .or(fallback_artist)
        .unwrap_or_else(|| "Unknown Artist".to_string());

    let composer = tag.and_then(|t| {
        let list: Vec<String> = t
            .get_strings(&ItemKey::Composer)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if !list.is_empty() {
            Some(list.join("; "))
        } else {
            None
        }
    });

    let genre = tag
        .and_then(|t| t.get_string(&ItemKey::Genre))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let release_year = tag.and_then(|t| t.year());

    let track_number = tag
        .and_then(|t| t.track())
        .or_else(|| {
            tag.and_then(|t| {
                t.get_string(&ItemKey::TrackNumber)
                    .and_then(|s| s.split(&['/', ' '][..]).next().and_then(|p| p.trim().parse::<u32>().ok()))
            })
        })
        .or_else(|| extract_track_from_path(path));

    let disc_number = tag
        .and_then(|t| t.disk())
        .or_else(|| {
            tag.and_then(|t| {
                t.get_string(&ItemKey::DiscNumber)
                    .and_then(|s| s.split(&['/', ' '][..]).next().and_then(|p| p.trim().parse::<u32>().ok()))
            })
        })
        .or_else(|| extract_disc_from_path(path));

    let duration_secs = properties.duration().as_secs() as u32;

    let mut picture_data = None;
    let mut picture_mime = None;

    if let Some(t) = tag {
        if let Some(pic) = t.pictures().first() {
            picture_data = Some(pic.data().to_vec());
            picture_mime = pic.mime_type().map(|m| m.as_str().to_string());
        }
    }

    Some(RawTrackMeta {
        file_path,
        title,
        album_title,
        album_artist,
        track_artist,
        composer,
        genre,
        release_year,
        track_number,
        disc_number,
        duration_secs,
        picture_data,
        picture_mime,
    })
}

/// WMA (ASF形式) のヘッダーから Content Description Object を解析し、Author (曲のアーティスト) を取得する
pub fn read_asf_author(path: &Path) -> Option<String> {
    use std::fs::File;
    use std::io::Read;

    let mut file = File::open(path).ok()?;
    let mut header_buf = [0u8; 24];
    file.read_exact(&mut header_buf).ok()?;

    // ASF Header Object GUID: 30 26 B2 75 8E 66 CF 11 A6 D9 00 AA 00 62 CE 6C
    const ASF_HEADER_GUID: [u8; 16] = [
        0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
    ];
    if header_buf[..16] != ASF_HEADER_GUID {
        return None;
    }

    let header_size = u64::from_le_bytes(header_buf[16..24].try_into().ok()?);
    let read_size = (header_size as usize).min(1024 * 1024).max(24);

    let mut buf = vec![0u8; read_size];
    buf[..24].copy_from_slice(&header_buf);
    let _ = file.read_exact(&mut buf[24..read_size]);

    // ASF Content Description Object GUID: 33 26 B2 75 8E 66 CF 11 A6 D9 00 AA 00 62 CE 6C
    const CONTENT_DESC_GUID: [u8; 16] = [
        0x33, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
    ];

    let guid_pos = buf.windows(16).position(|window| window == CONTENT_DESC_GUID)?;

    let lengths_offset = guid_pos + 16 + 8;
    if lengths_offset + 10 > buf.len() {
        return None;
    }

    let title_len = u16::from_le_bytes(buf[lengths_offset..lengths_offset + 2].try_into().ok()?) as usize;
    let author_len = u16::from_le_bytes(buf[lengths_offset + 2..lengths_offset + 4].try_into().ok()?) as usize;

    if author_len == 0 {
        return None;
    }

    let data_offset = lengths_offset + 10;
    let author_offset = data_offset + title_len;
    if author_offset + author_len > buf.len() {
        return None;
    }

    let author_bytes = &buf[author_offset..author_offset + author_len];
    let u16_chars: Vec<u16> = author_bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();

    let author_str = String::from_utf16_lossy(&u16_chars);
    let trimmed = author_str.trim_matches(|c: char| c == '\0' || c.is_whitespace());
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[cfg(windows)]
fn read_track_metadata_windows(path: &Path) -> Option<RawTrackMeta> {
    use windows::core::HSTRING;
    use windows::Storage::StorageFile;

    let path_str = path.to_str()?;
    let hpath = HSTRING::from(path_str);
    let file = StorageFile::GetFileFromPathAsync(&hpath).ok()?.get().ok()?;
    let props = file.Properties().ok()?;
    let music_props = props.GetMusicPropertiesAsync().ok()?.get().ok()?;

    let file_path = path.to_string_lossy().to_string();
    let file_stem = path.file_stem()?.to_string_lossy().to_string();

    let title = music_props
        .Title()
        .ok()
        .map(|h| h.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| file_stem.clone());

    let parent_name = path
        .parent()
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    let grandparent_name = path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    let great_grandparent_name = path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    let (fallback_album, fallback_artist) = if let Some(ref pn) = parent_name {
        if is_disc_folder_name(pn) {
            (grandparent_name.clone(), great_grandparent_name)
        } else {
            (parent_name.clone(), grandparent_name.clone())
        }
    } else {
        (None, None)
    };

    let album_title = music_props
        .Album()
        .ok()
        .map(|h| h.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .or(fallback_album)
        .unwrap_or_else(|| "Unknown Album".to_string());

    // WMA 等で Windows MusicProperties.Artist() がコンピレーションの AlbumArtist と同じになるケースがあるため、
    // まず WMA の Author ヘッダー属性を優先し、無ければ MusicProperties.Artist() を使用する
    let asf_author = read_asf_author(path);
    let track_artist = asf_author.or_else(|| {
        music_props
            .Artist()
            .ok()
            .map(|h| h.to_string_lossy().trim().to_string())
            .filter(|s| !s.is_empty())
    });

    let album_artist = music_props
        .AlbumArtist()
        .ok()
        .map(|h| h.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| track_artist.clone())
        .or(fallback_artist)
        .unwrap_or_else(|| "Unknown Artist".to_string());

    let mut composer = None;
    if let Ok(composers) = music_props.Composers() {
        if let Ok(size) = composers.Size() {
            if size > 0 {
                let mut list = Vec::new();
                for i in 0..size {
                    if let Ok(c) = composers.GetAt(i) {
                        let c_str = c.to_string_lossy().trim().to_string();
                        if !c_str.is_empty() {
                            list.push(c_str);
                        }
                    }
                }
                if !list.is_empty() {
                    composer = Some(list.join("; "));
                }
            }
        }
    }

    let mut genre = None;
    if let Ok(genres) = music_props.Genre() {
        if let Ok(size) = genres.Size() {
            if size > 0 {
                if let Ok(g) = genres.GetAt(0) {
                    let g_str = g.to_string_lossy().trim().to_string();
                    if !g_str.is_empty() {
                        genre = Some(g_str);
                    }
                }
            }
        }
    }

    let track_number = match music_props.TrackNumber() {
        Ok(0) => extract_track_from_path(path),
        Ok(n) => Some(n),
        Err(_) => extract_track_from_path(path),
    };

    let release_year = match music_props.Year() {
        Ok(0) => None,
        Ok(y) => Some(y),
        Err(_) => None,
    };

    let duration_secs = match music_props.Duration() {
        Ok(ts) => (ts.Duration / 10_000_000).max(0) as u32,
        Err(_) => 0,
    };

    let disc_number = extract_disc_from_path(path);

    Some(RawTrackMeta {
        file_path,
        title,
        album_title,
        album_artist,
        track_artist,
        composer,
        genre,
        release_year,
        track_number,
        disc_number,
        duration_secs,
        picture_data: None,
        picture_mime: None,
    })
}

fn read_track_metadata_fallback(path: &Path) -> RawTrackMeta {
    let file_path = path.to_string_lossy().to_string();
    let file_stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Unknown".to_string());

    let parent_name = path
        .parent()
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    let grandparent_name = path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    let great_grandparent_name = path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());

    let (fallback_album, fallback_artist) = if let Some(ref pn) = parent_name {
        if is_disc_folder_name(pn) {
            (grandparent_name, great_grandparent_name)
        } else {
            (parent_name, grandparent_name)
        }
    } else {
        (None, None)
    };

    RawTrackMeta {
        file_path,
        title: file_stem,
        album_title: fallback_album.unwrap_or_else(|| "Unknown Album".to_string()),
        album_artist: fallback_artist.unwrap_or_else(|| "Unknown Artist".to_string()),
        track_artist: None,
        composer: None,
        genre: None,
        release_year: None,
        track_number: extract_track_from_path(path),
        disc_number: extract_disc_from_path(path),
        duration_secs: 0,
        picture_data: None,
        picture_mime: None,
    }
}

pub fn read_track_metadata(path: &Path) -> Option<RawTrackMeta> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");

    let mut meta = if ext.eq_ignore_ascii_case("wma") {
        #[cfg(windows)]
        let m = read_track_metadata_windows(path);
        #[cfg(not(windows))]
        let m: Option<RawTrackMeta> = None;

        m.or_else(|| read_track_metadata_lofty(path))
    } else {
        read_track_metadata_lofty(path).or_else(|| {
            #[cfg(windows)]
            {
                read_track_metadata_windows(path)
            }
            #[cfg(not(windows))]
            {
                None
            }
        })
    };

    if let Some(ref mut m) = meta {
        if m.disc_number.is_none() {
            m.disc_number = extract_disc_from_path(path);
        }
        if m.track_number.is_none() {
            m.track_number = extract_track_from_path(path);
        }
    }

    meta.or_else(|| Some(read_track_metadata_fallback(path)))
}

/// アルバムタグ・曲タグの重複省略ルールを計算するヘルパー
pub fn compute_default_tags(
    album_artist: &str,
    track_artist: Option<&str>,
    composer: Option<&str>,
    genre: Option<&str>,
    release_year: Option<u32>,
) -> (Vec<String>, Vec<String>) {
    let mut album_tags = Vec::new();
    let mut track_tags = Vec::new();

    // 1. アルバムタグ: ジャンル、アルバムアーティスト名、リリース年
    if let Some(g) = genre {
        let trimmed = g.trim();
        if !trimmed.is_empty() {
            album_tags.push(trimmed.to_string());
        }
    }

    let trimmed_album_artist = album_artist.trim();
    if !trimmed_album_artist.is_empty() && !trimmed_album_artist.eq_ignore_ascii_case("Unknown Artist") {
        album_tags.push(trimmed_album_artist.to_string());
    }

    if let Some(y) = release_year {
        if y > 0 {
            album_tags.push(y.to_string());
        }
    }

    // 2. 曲タグ: トラックアーティスト名、作曲者名
    // ルール①: アルバムアーティスト名とトラックアーティスト名が同じ場合、トラックアーティスト名のタグづけは省略。
    let mut effective_track_artist: Option<&str> = None;
    if let Some(ta) = track_artist {
        let trimmed_ta = ta.trim();
        if !trimmed_ta.is_empty()
            && !trimmed_ta.eq_ignore_ascii_case(trimmed_album_artist)
        {
            track_tags.push(trimmed_ta.to_string());
            effective_track_artist = Some(trimmed_ta);
        }
    }

    // ルール②: トラックアーティスト名と作曲者名が同じ場合、作曲者名のタグづけは省略。
    // 作曲者が「;」で区切られている場合、複数の作曲者とみなしそれぞれのタグを生成。
    // ※ トラックアーティスト名が省略された場合、または指定されている場合、直前のアーティスト名と比較
    if let Some(comp) = composer {
        let artist_to_compare = effective_track_artist
            .or_else(|| track_artist.map(|s| s.trim()))
            .unwrap_or(trimmed_album_artist);

        for single_comp in comp.split([';', '；']) {
            let trimmed = single_comp.trim();
            if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case(artist_to_compare) {
                if !track_tags.iter().any(|t| t.eq_ignore_ascii_case(trimmed)) {
                    track_tags.push(trimmed.to_string());
                }
            }
        }
    }

    (album_tags, track_tags)
}

pub fn save_cover_art(
    cache_dir: &Path,
    album_key: &str,
    data: &[u8],
    mime: Option<&str>,
) -> Option<String> {
    let mut hasher = Sha256::new();
    hasher.update(album_key.as_bytes());
    let hash = format!("{:x}", hasher.finalize());

    let ext = match mime {
        Some("image/png") => "png",
        Some("image/webp") => "webp",
        Some("image/avif") => "avif",
        _ => "jpg",
    };

    let filename = format!("cover_{}.{}", &hash[..16], ext);
    let target_path = cache_dir.join(&filename);

    let should_write = if target_path.exists() {
        let existing_size = fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0);
        // 既存キャッシュが2KB以下のダミー画像で、新しいデータが2KB超の場合、上書き更新する
        existing_size <= 2048 && data.len() > 2048
    } else {
        true
    };

    if should_write {
        let _ = fs::create_dir_all(cache_dir);
        if fs::write(&target_path, data).is_err() {
            return None;
        }
    }

    Some(target_path.to_string_lossy().to_string())
}

pub fn scan_and_save_directory(
    conn: &mut Connection,
    dir_path: &Path,
    cache_dir: &Path,
) -> Result<LibraryData, String> {
    let mut files = Vec::new();
    for entry in WalkDir::new(dir_path).into_iter().filter_map(|e| e.ok()) {
        let path = entry.path();
        if path.is_file() && is_supported_audio(path) {
            files.push(path.to_path_buf());
        }
    }

    if files.is_empty() {
        let albums = get_all_albums(conn).map_err(|e| e.to_string())?;
        let tags = get_all_tags(conn).map_err(|e| e.to_string())?;
        return Ok(LibraryData {
            albums,
            tags,
            total_tracks: 0,
        });
    }

    // トラックメタデータを抽出
    let mut raw_tracks = Vec::new();
    for path in &files {
        if let Some(meta) = read_track_metadata(path) {
            raw_tracks.push(meta);
        }
    }

    let tx = conn.transaction().map_err(|e| e.to_string())?;

    // アルバム単位にグループ化
    struct AlbumGroup {
        title: String,
        artist: String,
        genre: Option<String>,
        year: Option<u32>,
        cover_data: Option<(Vec<u8>, Option<String>)>,
        tracks: Vec<RawTrackMeta>,
    }

    let mut album_groups: HashMap<(String, String), AlbumGroup> = HashMap::new();

    for meta in raw_tracks {
        let key = (meta.album_title.clone(), meta.album_artist.clone());
        let entry = album_groups.entry(key).or_insert_with(|| AlbumGroup {
            title: meta.album_title.clone(),
            artist: meta.album_artist.clone(),
            genre: meta.genre.clone(),
            year: meta.release_year,
            cover_data: meta.picture_data.as_ref().map(|d| (d.clone(), meta.picture_mime.clone())),
            tracks: Vec::new(),
        });

        if entry.cover_data.is_none() && meta.picture_data.is_some() {
            entry.cover_data = meta.picture_data.as_ref().map(|d| (d.clone(), meta.picture_mime.clone()));
        }
        if entry.genre.is_none() && meta.genre.is_some() {
            entry.genre = meta.genre.clone();
        }
        if entry.year.is_none() && meta.release_year.is_some() {
            entry.year = meta.release_year;
        }

        entry.tracks.push(meta);
    }

    let mut total_tracks_inserted = 0;

    for ((_, _), group) in album_groups {
        // トラックが既に登録済みか確認し、未登録のトラックのみを抽出
        let mut existing_album_id: Option<i64> = None;
        let mut new_tracks: Vec<RawTrackMeta> = Vec::new();

        for track_meta in group.tracks {
            let existing: Result<(i64, i64), _> = tx.query_row(
                "SELECT id, album_id FROM tracks WHERE file_path = ?1",
                params![track_meta.file_path],
                |row| Ok((row.get(0)?, row.get(1)?)),
            );
            if let Ok((_track_id, alb_id)) = existing {
                if existing_album_id.is_none() {
                    existing_album_id = Some(alb_id);
                }
            } else {
                new_tracks.push(track_meta);
            }
        }

        // グループ内の全トラックが既に登録済みの場合はスキップ（編集済みのタイトル・カバー・タグ・Primary設定を保護）
        if new_tracks.is_empty() {
            continue;
        }

        // 既存トラックから album_id が見つからなかった場合、同名のアルバムが既にあるか確認
        if existing_album_id.is_none() {
            existing_album_id = tx
                .query_row(
                    "SELECT id FROM albums WHERE title = ?1 AND artist = ?2",
                    params![group.title, group.artist],
                    |row| row.get(0),
                )
                .ok();
        }

        let album_id = if let Some(alb_id) = existing_album_id {
            // 既存アルバムに未登録曲を追加する場合: カバー画像や既存タグ・Primaryタグは上書きしない
            tx.execute(
                "UPDATE albums SET
                    release_year = COALESCE(release_year, ?1),
                    genre = COALESCE(genre, ?2)
                 WHERE id = ?3",
                params![group.year, group.genre, alb_id],
            )
            .map_err(|e| e.to_string())?;
            alb_id
        } else {
            // 新規アルバムの登録
            let cover_data = group.cover_data.or_else(|| {
                if let Some(first_track) = new_tracks.first() {
                    let track_path = Path::new(&first_track.file_path);
                    let parent = track_path.parent();
                    // 1. トラックが存在するフォルダ (例: .../Album/ または .../Album/Disc 1/)
                    if let Some(c) = parent.and_then(find_folder_cover) {
                        return Some(c);
                    }
                    // 2. 親フォルダ (例: .../Album/Disc 1/ の場合の .../Album/)
                    if let Some(grandparent) = parent.and_then(|p| p.parent()) {
                        if let Some(c) = find_folder_cover(grandparent) {
                            return Some(c);
                        }
                    }
                    None
                } else {
                    None
                }
            });

            let cover_url = if let Some((data, mime)) = cover_data {
                let key = format!("{}-{}", group.title, group.artist);
                save_cover_art(cache_dir, &key, &data, mime.as_deref())
            } else {
                None
            };

            tx.execute(
                "INSERT INTO albums (title, artist, release_year, genre, cover_url)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![group.title, group.artist, group.year, group.genre, cover_url],
            )
            .map_err(|e| e.to_string())?;

            let new_alb_id = tx.last_insert_rowid();

            // アルバムデフォルトタグの登録（新規アルバム作成時のみ）
            insert_default_album_tags(
                &tx,
                new_alb_id,
                &group.artist,
                group.genre.as_deref(),
                group.year,
            );

            new_alb_id
        };

        // 未登録トラックの登録
        for track_meta in new_tracks {
            tx.execute(
                "INSERT INTO tracks (album_id, title, artist, composer, track_number, disc_number, duration_secs, file_path)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    album_id,
                    track_meta.title,
                    track_meta.track_artist,
                    track_meta.composer,
                    track_meta.track_number,
                    track_meta.disc_number,
                    track_meta.duration_secs,
                    track_meta.file_path,
                ],
            )
            .map_err(|e| e.to_string())?;

            let track_id = tx.last_insert_rowid();
            total_tracks_inserted += 1;

            // 曲デフォルトタグの登録（新規トラック登録時のみ）
            insert_default_track_tags(
                &tx,
                track_id,
                &group.artist,
                track_meta.track_artist.as_deref(),
                track_meta.composer.as_deref(),
            );
        }
    }

    tx.commit().map_err(|e| e.to_string())?;

    let albums = get_all_albums(conn).map_err(|e| e.to_string())?;
    let tags = get_all_tags(conn).map_err(|e| e.to_string())?;
    let total_tracks = albums.iter().map(|a| a.track_count).sum::<usize>().max(total_tracks_inserted);

    Ok(LibraryData {
        albums,
        tags,
        total_tracks,
    })
}

fn insert_default_album_tags(
    conn: &Connection,
    album_id: i64,
    artist: &str,
    genre: Option<&str>,
    release_year: Option<u32>,
) {
    let (album_tags, _) = compute_default_tags(artist, None, None, genre, release_year);

    for at in album_tags {
        let (category, is_primary) = if genre == Some(at.as_str()) {
            ("genre", 1)
        } else if at == artist {
            ("artist", 1)
        } else if release_year.map(|year| year.to_string()) == Some(at.clone()) {
            ("release_year", 1)
        } else {
            ("other", 0)
        };
        if let Ok(tag_id) = get_or_create_tag_with_category(conn, &at, category) {
            if tag_id > 0 {
                let _ = conn.execute(
                    "INSERT INTO album_tags (album_id, tag_id, is_primary) VALUES (?1, ?2, ?3)
                     ON CONFLICT(album_id, tag_id) DO UPDATE SET is_primary = MAX(album_tags.is_primary, excluded.is_primary)",
                    params![album_id, tag_id, is_primary],
                );
            }
        }
    }
}

fn insert_default_track_tags(
    conn: &Connection,
    track_id: i64,
    album_artist: &str,
    track_artist: Option<&str>,
    composer: Option<&str>,
) {
    let (_, track_tags) = compute_default_tags(album_artist, track_artist, composer, None, None);

    for tt in track_tags {
        let is_composer = composer.map_or(false, |comp| {
            comp.split([';', '；'])
                .any(|c| c.trim().eq_ignore_ascii_case(tt.as_str()))
        });

        let category = if track_artist == Some(tt.as_str()) {
            "artist"
        } else if is_composer {
            "composer"
        } else {
            "other"
        };
        if let Ok(tag_id) = get_or_create_tag_with_category(conn, &tt, category) {
            if tag_id > 0 {
                let _ = conn.execute(
                    "INSERT OR IGNORE INTO track_tags (track_id, tag_id) VALUES (?1, ?2)",
                    params![track_id, tag_id],
                );
            }
        }
    }
}

/// 指定アルバムのタイトルとカバー画像を維持したまま、その他のメタデータ・タグを破棄し
/// 音楽ファイルから再読み込みして反映する。
pub fn reload_album_metadata(
    conn: &mut Connection,
    album_id: i64,
) -> Result<ReloadAlbumResult, String> {
    let current_title: String = conn
        .query_row(
            "SELECT title FROM albums WHERE id = ?1",
            params![album_id],
            |row| row.get(0),
        )
        .map_err(|_| "対象のアルバムが見つかりませんでした".to_string())?;

    let existing_tracks: Vec<(i64, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, file_path
                 FROM tracks
                 WHERE album_id = ?1
                 ORDER BY COALESCE(disc_number, 1) ASC, COALESCE(track_number, 9999) ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![album_id], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;

        let mut list = Vec::new();
        for r in rows {
            list.push(r.map_err(|e| e.to_string())?);
        }
        list
    };

    if existing_tracks.is_empty() {
        return Err("再読み込み対象のトラックがありません".to_string());
    }

    let mut reloaded_tracks: Vec<(i64, RawTrackMeta)> = Vec::new();
    let mut missing_track_ids: Vec<i64> = Vec::new();

    for (track_id, file_path) in existing_tracks {
        let path = Path::new(&file_path);
        if path.exists() && path.is_file() {
            if let Some(meta) = read_track_metadata(path) {
                reloaded_tracks.push((track_id, meta));
            } else {
                missing_track_ids.push(track_id);
            }
        } else {
            missing_track_ids.push(track_id);
        }
    }

    if reloaded_tracks.is_empty() {
        return Err(
            "対象の音楽ファイルが見つかりませんでした。ファイルが移動または削除された可能性があります。"
                .to_string(),
        );
    }

    let new_artist = reloaded_tracks
        .iter()
        .find_map(|(_, m)| {
            let trimmed = m.album_artist.trim();
            if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("Unknown Artist") {
                Some(trimmed.to_string())
            } else {
                None
            }
        })
        .unwrap_or_else(|| {
            reloaded_tracks
                .first()
                .map(|(_, m)| m.album_artist.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Unknown Artist".to_string())
        });

    let new_genre = reloaded_tracks
        .iter()
        .find_map(|(_, m)| m.genre.clone());

    let new_release_year = reloaded_tracks
        .iter()
        .find_map(|(_, m)| m.release_year.filter(|&y| y > 0));

    let conflict_exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM albums WHERE title = ?1 AND artist = ?2 AND id != ?3)",
            params![current_title, new_artist, album_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;

    if conflict_exists {
        return Err(format!(
            "同じアルバムタイトル「{}」・アーティスト「{}」のアルバムが既に存在するため更新できません",
            current_title, new_artist
        ));
    }

    let tx = conn.transaction().map_err(|e| e.to_string())?;

    // アルバムタグ・曲タグをいったんすべて破棄
    tx.execute("DELETE FROM album_tags WHERE album_id = ?1", params![album_id])
        .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM track_tags WHERE track_id IN (SELECT id FROM tracks WHERE album_id = ?1)",
        params![album_id],
    )
    .map_err(|e| e.to_string())?;

    // 存在しない音楽ファイルのトラックを削除
    for missing_id in &missing_track_ids {
        tx.execute(
            "DELETE FROM playlist_tracks WHERE track_id = ?1",
            params![missing_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM tracks WHERE id = ?1", params![missing_id])
            .map_err(|e| e.to_string())?;
    }

    // このアルバム専用だった古いタグを解放してから再登録する
    let _ = cleanup_unused_tags(&tx);

    // アルバムのタイトルとカバー画像は維持し、artist / release_year / genre を再反映
    tx.execute(
        "UPDATE albums SET artist = ?1, release_year = ?2, genre = ?3 WHERE id = ?4",
        params![new_artist, new_release_year, new_genre, album_id],
    )
    .map_err(|e| e.to_string())?;

    // デフォルトアルバムタグを再生成
    insert_default_album_tags(
        &tx,
        album_id,
        &new_artist,
        new_genre.as_deref(),
        new_release_year,
    );

    // 各トラックのメタデータとデフォルト曲タグを再反映
    for (track_id, meta) in &reloaded_tracks {
        tx.execute(
            "UPDATE tracks
             SET title = ?1,
                 artist = ?2,
                 composer = ?3,
                 track_number = ?4,
                 disc_number = ?5,
                 duration_secs = ?6
             WHERE id = ?7",
            params![
                meta.title,
                meta.track_artist,
                meta.composer,
                meta.track_number,
                meta.disc_number,
                meta.duration_secs,
                track_id,
            ],
        )
        .map_err(|e| e.to_string())?;

        insert_default_track_tags(
            &tx,
            *track_id,
            &new_artist,
            meta.track_artist.as_deref(),
            meta.composer.as_deref(),
        );
    }

    tx.commit().map_err(|e| e.to_string())?;

    let album = get_album(conn, album_id).map_err(|e| e.to_string())?;
    let tracks = get_album_tracks(conn, album_id).map_err(|e| e.to_string())?;

    Ok(ReloadAlbumResult { album, tracks })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_default_tags_rule() {
        // 条件1: アルバムアーティストとトラックアーティストが同一、トラックアーティストと作曲者が同一の場合
        let (album_tags, track_tags) = compute_default_tags(
            "米津玄師",
            Some("米津玄師"),
            Some("米津玄師"),
            Some("J-POP"),
            Some(2020),
        );
        assert_eq!(album_tags, vec!["J-POP", "米津玄師", "2020"]);
        assert!(track_tags.is_empty(), "アーティストと作曲者が同一の場合は曲タグは省略");

        // 条件2: トラックアーティストがアルバムアーティストと異なる場合
        let (album_tags2, track_tags2) = compute_default_tags(
            "Various Artists",
            Some("椎名林檎"),
            Some("椎名林檎"),
            Some("Rock"),
            Some(2015),
        );
        assert_eq!(album_tags2, vec!["Rock", "Various Artists", "2015"]);
        assert_eq!(track_tags2, vec!["椎名林檎"], "トラックアーティストが付与され、作曲者（同一）は省略");

        // 条件3: トラックアーティストと作曲者が異なる場合
        let (_, track_tags3) = compute_default_tags(
            "宇多田ヒカル",
            Some("宇多田ヒカル"),
            Some("小室哲哉"),
            Some("Pop"),
            None,
        );
        assert_eq!(track_tags3, vec!["小室哲哉"], "トラックアーティストはアルバムと同一で省略、異なる作曲者のみ付与");
    }

    #[test]
    fn test_read_doors_wma_metadata() {
        let p = std::path::Path::new(r"D:\Music\The Doors\Legacy- The Absolute Best Disc 1\01 Break on Through (To the Other Side).wma");
        if p.exists() {
            let meta = read_track_metadata(p);
            assert!(meta.is_some(), "Should read metadata from WMA");
            let m = meta.unwrap();
            println!("Title: {}", m.title);
            println!("Album: {}", m.album_title);
            println!("Artist: {}", m.album_artist);
            println!("Duration: {}s", m.duration_secs);
            assert_eq!(m.title, "Break on Through (To the Other Side)");
            assert!(m.album_title.contains("Legacy"));
            assert_eq!(m.album_artist, "The Doors");
            assert!(m.duration_secs > 0);
        }
    }

    #[test]
    fn test_find_folder_cover() {
        let p = std::path::Path::new(r"D:\Music\The Doors\Legacy- The Absolute Best Disc 1");
        if p.exists() {
            let cover = find_folder_cover(p);
            assert!(cover.is_some(), "Should find Folder.jpg in album directory");
            let (data, mime) = cover.unwrap();
            assert!(!data.is_empty());
            assert_eq!(mime, Some("image/jpeg".to_string()));
            println!("Found cover art of {} bytes", data.len());
        }
    }

    #[test]
    fn test_scan_and_save_doors_album() {
        let p = std::path::Path::new(r"D:\Music\The Doors\Legacy- The Absolute Best Disc 1");
        if p.exists() {
            let mut conn = Connection::open_in_memory().unwrap();
            crate::db::init_db(&conn).unwrap();
            let temp_cache = std::env::temp_dir().join("tagPlayer_test_covers");
            let result = scan_and_save_directory(&mut conn, p, &temp_cache).unwrap();
            println!("Albums found: {}", result.albums.len());
            println!("Total tracks: {}", result.total_tracks);
            println!("Tags: {:?}", result.tags.iter().map(|t| &t.name).collect::<Vec<_>>());
            assert_eq!(result.albums.len(), 1);
            assert_eq!(result.total_tracks, 19);
            assert!(!result.tags.is_empty());
            assert!(result.albums[0].cover_url.is_some());
        }
    }

    #[test]
    fn test_read_debussy_wma() {
        let p = std::path::Path::new(r"D:\Music\Various Artists\Debussy- Les Trois Sonates, The Late Works\01 Debussy- Violin Sonata In G Minor, L 140 - 1. Allegro Vivo.wma");
        if p.exists() {
            let meta = read_track_metadata(p).expect("Should read metadata");
            println!("DEBUG META: title={}", meta.title);
            println!("DEBUG META: album_title={}", meta.album_title);
            println!("DEBUG META: album_artist={}", meta.album_artist);
            println!("DEBUG META: track_artist={:?}", meta.track_artist);
            println!("DEBUG META: composer={:?}", meta.composer);

            assert_eq!(meta.album_artist, "Various Artists");
            assert_eq!(meta.track_artist, Some("Isabelle Faust, Alexander Melnikov".to_string()));

            let (album_tags, track_tags) = compute_default_tags(
                &meta.album_artist,
                meta.track_artist.as_deref(),
                meta.composer.as_deref(),
                meta.genre.as_deref(),
                meta.release_year,
            );
            println!("DEBUG album_tags={:?}", album_tags);
            println!("DEBUG track_tags={:?}", track_tags);

            assert!(track_tags.contains(&"Isabelle Faust, Alexander Melnikov".to_string()));
            assert!(track_tags.contains(&"Claude Debussy".to_string()));
        }
    }

    #[test]
    fn test_find_folder_cover_bob_marley_catch_a_fire() {
        let p = std::path::Path::new(r"D:\Music\Bob Marley & The Wailers\Catch a Fire [Deluxe Edition] Disc 1");
        if p.exists() {
            let cover = find_folder_cover(p);
            assert!(cover.is_some(), "Should find album cover art in Catch a Fire Disc 1 directory");
            let (data, mime) = cover.unwrap();
            println!("Catch a Fire cover size: {} bytes, mime: {:?}", data.len(), mime);
            // 1,305 バイトの真っ黒な Folder.jpg ではなく、29,335 バイトの本物のジャケットが選ばれること
            assert!(data.len() > 2000, "Should ignore dummy Folder.jpg (1305 bytes) and select large cover");
            assert_eq!(data.len(), 29335);
        }
    }

    #[test]
    fn test_compute_default_tags_multiple_composers() {
        let (album_tags, track_tags) = compute_default_tags(
            "The Beatles",
            None,
            Some("John Lennon; Paul McCartney"),
            Some("Rock"),
            Some(1969),
        );
        assert_eq!(album_tags, vec!["Rock", "The Beatles", "1969"]);
        assert_eq!(track_tags, vec!["John Lennon", "Paul McCartney"]);

        // 全角セミコロンやスペース混じり
        let (_, track_tags_zenkaku) = compute_default_tags(
            "Band",
            None,
            Some("作曲者A ； 作曲者B ; 作曲者C"),
            None,
            None,
        );
        assert_eq!(track_tags_zenkaku, vec!["作曲者A", "作曲者B", "作曲者C"]);

        // トラックアーティストと作曲者の片方が一致する場合の除外
        let (_, track_tags_partial) = compute_default_tags(
            "Simon & Garfunkel",
            Some("Paul Simon"),
            Some("Paul Simon; Arthur Garfunkel"),
            None,
            None,
        );
        assert_eq!(track_tags_partial, vec!["Paul Simon", "Arthur Garfunkel"]);
    }

    #[test]
    fn test_rescan_preserves_edited_album_and_tracks() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();

        let temp_dir = std::env::temp_dir().join(format!(
            "tagPlayer_rescan_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let album_dir = temp_dir.join("TestArtist").join("TestAlbum");
        let cache_dir = temp_dir.join("cache");
        fs::create_dir_all(&album_dir).unwrap();
        fs::create_dir_all(&cache_dir).unwrap();

        // ダミー音楽ファイルを作成（フォールバックメタデータで title="01 Song", album="TestAlbum", artist="TestArtist"）
        let file1 = album_dir.join("01 Song.mp3");
        fs::write(&file1, b"dummy audio content").unwrap();

        // 1回目のスキャン
        let res1 = scan_and_save_directory(&mut conn, &album_dir, &cache_dir).unwrap();
        assert_eq!(res1.albums.len(), 1);
        let album_id = res1.albums[0].id;
        assert_eq!(res1.albums[0].title, "TestAlbum");
        assert!(res1.albums[0].tags.contains(&"TestArtist".to_string()));

        // ユーザー編集をシミュレート:
        // 1) アルバムタイトルを変更
        crate::db::update_album_title(&conn, album_id, "Edited Album Title").unwrap();
        // 2) カスタムカバーを設定
        crate::db::update_album_cover(&conn, album_id, Some("C:/custom_cover.jpg")).unwrap();
        // 3) デフォルトのアーティストタグを削除し、カスタムタグを追加してPrimaryに設定
        crate::db::remove_album_tag(&conn, album_id, "TestArtist").unwrap();
        crate::db::add_album_tag(&conn, album_id, "CustomGenre", "genre").unwrap();
        crate::db::set_album_primary_tag(&conn, album_id, "CustomGenre", true).unwrap();

        // 2回目のスキャン（同じフォルダを再登録）
        let res2 = scan_and_save_directory(&mut conn, &album_dir, &cache_dir).unwrap();

        // 重複アルバムが作られず、編集内容がすべて保持されていること
        assert_eq!(res2.albums.len(), 1);
        let alb = &res2.albums[0];
        assert_eq!(alb.id, album_id);
        assert_eq!(alb.title, "Edited Album Title");
        assert_eq!(alb.cover_url.as_deref(), Some("C:/custom_cover.jpg"));
        assert!(!alb.tags.contains(&"TestArtist".to_string()), "削除したデフォルトタグが復活しないこと");
        assert!(alb.tags.contains(&"CustomGenre".to_string()));
        assert_eq!(alb.primary_tags, vec!["CustomGenre"]);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_reload_album_metadata_keeps_title_and_cover_and_resets_rest() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();

        let temp_dir = std::env::temp_dir().join(format!(
            "tagPlayer_reload_meta_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let album_dir = temp_dir.join("ReloadArtist").join("OriginalAlbum");
        let cache_dir = temp_dir.join("cache");
        fs::create_dir_all(&album_dir).unwrap();
        fs::create_dir_all(&cache_dir).unwrap();

        let file1 = album_dir.join("01 First Song.mp3");
        let file2 = album_dir.join("02 Second Song.mp3");
        fs::write(&file1, b"dummy audio 1").unwrap();
        fs::write(&file2, b"dummy audio 2").unwrap();

        let scan_res = scan_and_save_directory(&mut conn, &album_dir, &cache_dir).unwrap();
        assert_eq!(scan_res.albums.len(), 1);
        let album_id = scan_res.albums[0].id;
        let initial_tracks = crate::db::get_album_tracks(&conn, album_id).unwrap();
        assert_eq!(initial_tracks.len(), 2);

        // ユーザー編集をシミュレート: タイトル・カバー画像・アルバムタグ・曲タグ・古いメタデータを変更
        crate::db::update_album_title(&conn, album_id, "Custom Kept Title").unwrap();
        crate::db::update_album_cover(&conn, album_id, Some("C:/custom_kept_cover.png")).unwrap();
        conn.execute(
            "UPDATE albums SET artist = 'Stale Artist', genre = 'Stale Genre', release_year = 1999 WHERE id = ?1",
            params![album_id],
        )
        .unwrap();
        crate::db::remove_album_tag(&conn, album_id, "ReloadArtist").unwrap();
        crate::db::add_album_tag(&conn, album_id, "UserCustomAlbumTag", "other").unwrap();
        crate::db::add_track_tag(&conn, initial_tracks[0].id, "UserCustomTrackTag", "other").unwrap();
        conn.execute(
            "UPDATE tracks SET title = 'Stale Track Title', artist = 'Stale Track Artist', composer = 'Stale Composer', track_number = 99 WHERE id = ?1",
            params![initial_tracks[0].id],
        )
        .unwrap();

        // 2曲目のファイルを削除し、1曲目のみ存在する状態で再読み込み
        fs::remove_file(&file2).unwrap();

        let reloaded = reload_album_metadata(&mut conn, album_id).unwrap();

        // タイトルとカバー画像は維持されていること
        assert_eq!(reloaded.album.id, album_id);
        assert_eq!(reloaded.album.title, "Custom Kept Title");
        assert_eq!(
            reloaded.album.cover_url.as_deref(),
            Some("C:/custom_kept_cover.png")
        );

        // その他のアルバムメタデータ・タグはいったん破棄され、再読み込みが反映されていること
        assert_eq!(reloaded.album.artist, "ReloadArtist");
        assert_eq!(reloaded.album.genre, None);
        assert_eq!(reloaded.album.release_year, None);
        assert_eq!(reloaded.album.tags, vec!["ReloadArtist"]);
        assert_eq!(reloaded.album.primary_tags, vec!["ReloadArtist"]);

        // 削除されたファイルのトラックは除外され、残ったトラックのメタデータとタグが再読み込みされていること
        assert_eq!(reloaded.tracks.len(), 1);
        assert_eq!(reloaded.tracks[0].id, initial_tracks[0].id);
        assert_eq!(reloaded.tracks[0].title, "01 First Song");
        assert_eq!(reloaded.tracks[0].artist, None);
        assert_eq!(reloaded.tracks[0].composer, None);
        assert_eq!(reloaded.tracks[0].track_number, Some(1));
        assert!(reloaded.tracks[0].tags.is_empty());

        // 使われなくなったカスタムタグが掃除されていること
        let all_tags = crate::db::get_all_tags(&conn).unwrap();
        assert!(!all_tags.iter().any(|t| t.name == "UserCustomAlbumTag"));
        assert!(!all_tags.iter().any(|t| t.name == "UserCustomTrackTag"));

        // 全ファイルが消えた場合はエラーとなり、既存データが破壊されないこと
        fs::remove_file(&file1).unwrap();
        let err_res = reload_album_metadata(&mut conn, album_id);
        assert!(err_res.is_err());
        let still_existing = crate::db::get_album_tracks(&conn, album_id).unwrap();
        assert_eq!(still_existing.len(), 1);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_find_folder_cover_and_save_avif() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("tagPlayer_avif_test_{}", unique));
        let cache_dir = temp_dir.join("cache");
        fs::create_dir_all(&cache_dir).unwrap();

        let other_jpg = temp_dir.join("other.jpg");
        let cover_avif = temp_dir.join("cover.avif");
        fs::write(&other_jpg, vec![0xFFu8; 4096]).unwrap();
        let avif_bytes = vec![0x00u8; 4096];
        fs::write(&cover_avif, &avif_bytes).unwrap();

        let cover = find_folder_cover(&temp_dir);
        assert!(cover.is_some(), "Should find cover.avif in directory");
        let (data, mime) = cover.unwrap();
        assert_eq!(data, avif_bytes);
        assert_eq!(mime.as_deref(), Some("image/avif"));

        let saved_path = save_cover_art(&cache_dir, "TestAlbum-TestArtist", &data, mime.as_deref());
        assert!(saved_path.is_some(), "Should save AVIF cover art to cache");
        let saved_path_str = saved_path.unwrap();
        assert!(
            saved_path_str.ends_with(".avif"),
            "Cached AVIF cover should have .avif extension, got {}",
            saved_path_str
        );
        assert!(Path::new(&saved_path_str).exists());

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
