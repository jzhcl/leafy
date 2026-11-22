//! 音频元数据解析：lofty 读取标签与属性，输出对齐渲染端 AudioMetadata 的 JSON。

use lofty::file::{AudioFile, FileType, TaggedFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::read_from_path;
use lofty::tag::{Accessor, ItemKey};
use serde_json::{json, Map, Value};

fn file_type_str(file_type: FileType) -> &'static str {
    match file_type {
        FileType::Aac => "AAC",
        FileType::Aiff => "AIFF",
        FileType::Ape => "APE",
        FileType::Flac => "FLAC",
        FileType::Mpeg => "MPEG",
        FileType::Mp4 => "MP4",
        FileType::Mpc => "MPC",
        FileType::Opus => "Opus",
        FileType::Vorbis => "Vorbis",
        FileType::Speex => "Speex",
        FileType::Wav => "WAV",
        FileType::WavPack => "WavPack",
        FileType::Custom(_) => "Custom",
        _ => "Unknown",
    }
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn audio_parseAudioMetadata(path: String) -> Result<Value, String> {
    let tagged = read_from_path(&path).map_err(|e| e.to_string())?;
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());

    let mut common = Map::new();
    common.insert(
        "title".into(),
        json!(tag.and_then(|t| t.title()).map(|v| v.into_owned())),
    );

    let artists: Vec<String> = tag
        .map(|t| {
            let mut list: Vec<String> = t
                .get_strings(&ItemKey::TrackArtists)
                .map(str::to_string)
                .collect();
            if list.is_empty() {
                if let Some(artist) = t.artist() {
                    list.push(artist.into_owned());
                }
            }
            list
        })
        .unwrap_or_default();
    common.insert("artists".into(), json!(artists));

    common.insert(
        "album".into(),
        json!(tag.and_then(|t| t.album()).map(|v| v.into_owned())),
    );
    common.insert(
        "albumArtist".into(),
        json!(tag.and_then(|t| t.get_string(&ItemKey::AlbumArtist))),
    );
    common.insert(
        "genre".into(),
        json!(tag.and_then(|t| t.genre()).map(|v| v.into_owned())),
    );
    common.insert("year".into(), json!(tag.and_then(|t| t.year())));
    common.insert(
        "comment".into(),
        json!(tag.and_then(|t| t.comment()).map(|v| v.into_owned())),
    );
    common.insert("track".into(), json!(tag.and_then(|t| t.track())));
    common.insert("disk".into(), json!(tag.and_then(|t| t.disk())));
    common.insert(
        "pictureCount".into(),
        json!(tag.map(|t| t.pictures().len()).unwrap_or(0)),
    );

    let lyrics: Vec<Value> = tag
        .and_then(|t| t.get_string(&ItemKey::Lyrics))
        .map(|text| vec![json!({ "language": Value::Null, "description": Value::Null, "text": text })])
        .unwrap_or_default();
    common.insert("lyrics".into(), json!(lyrics));

    let props = tagged.properties();
    let container = file_type_str(tagged.file_type());
    let mut format = Map::new();
    format.insert("duration".into(), json!(props.duration().as_secs_f64()));
    // lofty 返回 kbps，渲染端按 bps 判定音质（HQ 阈值 256000）。
    format.insert(
        "bitrate".into(),
        json!(props
            .audio_bitrate()
            .or_else(|| props.overall_bitrate())
            .map(|kbps| kbps * 1000)),
    );
    format.insert("sampleRate".into(), json!(props.sample_rate()));
    format.insert("bitsPerSample".into(), json!(props.bit_depth()));
    format.insert("codec".into(), json!(container));
    format.insert("container".into(), json!(container));

    Ok(json!({ "common": common, "format": format }))
}

/// 从所有标签里挑一张封面：优先 Front Cover，否则取第一张。
fn pick_cover_picture(tagged: &TaggedFile) -> Option<&Picture> {
    let mut fallback = None;
    for tag in tagged.tags() {
        for picture in tag.pictures() {
            if picture.pic_type() == PictureType::CoverFront {
                return Some(picture);
            }
            if fallback.is_none() {
                fallback = Some(picture);
            }
        }
    }
    fallback
}

/// 由图片 mime 推断落盘扩展名；未知类型回退 .jpg。
fn cover_extension(mime: Option<&MimeType>) -> &'static str {
    match mime {
        Some(mime) => {
            let mime = mime.as_str().to_ascii_lowercase();
            if mime.contains("png") {
                ".png"
            } else if mime.contains("webp") {
                ".webp"
            } else {
                ".jpg"
            }
        }
        None => ".jpg",
    }
}

/// 读取内嵌封面并落盘，返回绝对路径。Ok(None) 表示文件确实没有内嵌图（终态）。
fn extract_cover(path: &str, dest_dir: &str, base_name: &str) -> Result<Option<String>, String> {
    let tagged = read_from_path(path).map_err(|e| format!("读取音频文件失败: {}", e))?;
    let Some(picture) = pick_cover_picture(&tagged) else {
        return Ok(None);
    };
    std::fs::create_dir_all(dest_dir).map_err(|e| format!("创建封面目录失败: {}", e))?;
    let file_name = format!("{}{}", base_name, cover_extension(picture.mime_type()));
    let dest = std::path::Path::new(dest_dir).join(file_name);
    std::fs::write(&dest, picture.data()).map_err(|e| format!("写入封面失败: {}", e))?;
    Ok(Some(dest.to_string_lossy().into_owned()))
}

#[tauri::command(rename_all = "snake_case")]
#[allow(non_snake_case)]
pub async fn audio_extractCover(
    path: String,
    dest_dir: String,
    base_name: String,
) -> Result<Option<String>, String> {
    extract_cover(&path, &dest_dir, &base_name)
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn audio_embedTags(input: Value) -> Result<Value, String> {
    let _ = input;
    Err("音频标签写入尚未实现".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    /// 造一个最小可解析的 PCM WAV（无任何标签）。
    fn build_plain_wav(path: &Path) {
        let sample_rate: u32 = 8000;
        let channels: u16 = 1;
        let bits: u16 = 16;
        let data_len: u32 = 1600;
        let byte_rate = sample_rate * channels as u32 * (bits as u32 / 8);
        let block_align = channels * (bits / 8);

        let mut buf = Vec::new();
        buf.extend_from_slice(b"RIFF");
        buf.extend_from_slice(&(36 + data_len).to_le_bytes());
        buf.extend_from_slice(b"WAVE");
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&16u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&channels.to_le_bytes());
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&byte_rate.to_le_bytes());
        buf.extend_from_slice(&block_align.to_le_bytes());
        buf.extend_from_slice(&bits.to_le_bytes());
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&data_len.to_le_bytes());
        buf.extend(std::iter::repeat(0u8).take(data_len as usize));
        std::fs::write(path, buf).unwrap();
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("leafy-cover-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn cover_extension_maps_mime() {
        assert_eq!(cover_extension(Some(&MimeType::Png)), ".png");
        assert_eq!(
            cover_extension(Some(&MimeType::Unknown("image/webp".into()))),
            ".webp"
        );
        assert_eq!(cover_extension(Some(&MimeType::Jpeg)), ".jpg");
        assert_eq!(cover_extension(None), ".jpg");
    }

    #[test]
    fn extract_none_for_wav_without_cover() {
        let dir = temp_dir("no-cover");
        let wav = dir.join("plain.wav");
        build_plain_wav(&wav);
        let out = dir.join("out");
        let result = extract_cover(wav.to_str().unwrap(), out.to_str().unwrap(), "cover")
            .expect("读取无标签 WAV 应成功");
        assert!(result.is_none(), "无内嵌图的 WAV 应返回 Ok(None)");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_err_for_missing_file() {
        let dir = temp_dir("missing");
        let missing = dir.join("nope.mp3");
        let out = dir.join("out");
        let err = extract_cover(missing.to_str().unwrap(), out.to_str().unwrap(), "cover")
            .expect_err("不存在的路径应返回 Err");
        assert!(err.starts_with("读取音频文件失败"), "错误文案不符: {}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真实文件验证：在用户音乐库找第一个带内嵌封面的音频，抽出并断言。
    /// 依赖本机文件，默认忽略；用 `cargo test -- --ignored` 显式运行。
    #[test]
    #[ignore]
    fn extract_some_for_real_audio_with_cover() {
        let roots = [r"C:\Users\kun\Music\LightPlayer", r"C:\Users\kun\Music"];
        let mut source: Option<PathBuf> = None;
        'outer: for root in roots {
            let Ok(entries) = std::fs::read_dir(root) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_ascii_lowercase());
                if !matches!(ext.as_deref(), Some("mp3") | Some("flac") | Some("m4a") | Some("ogg")) {
                    continue;
                }
                if let Ok(tagged) = read_from_path(&path) {
                    if pick_cover_picture(&tagged).is_some() {
                        source = Some(path);
                        break 'outer;
                    }
                }
            }
        }

        let Some(source) = source else {
            panic!("未在音乐库中找到带内嵌封面的音频文件");
        };

        let expected_ext = {
            let tagged = read_from_path(&source).unwrap();
            let picture = pick_cover_picture(&tagged).expect("源文件应含封面");
            cover_extension(picture.mime_type()).trim_start_matches('.').to_string()
        };

        let dir = temp_dir("real");
        let written = extract_cover(source.to_str().unwrap(), dir.to_str().unwrap(), "cover")
            .expect("真实文件读取应成功")
            .expect("真实文件应含内嵌封面");
        let written = PathBuf::from(&written);
        assert!(written.is_absolute(), "返回路径应为绝对路径: {:?}", written);
        let len = std::fs::metadata(&written).expect("封面文件应存在").len();
        let ext = written.extension().and_then(|e| e.to_str()).unwrap_or("");
        assert!(len > 0, "封面文件不应为空");
        assert_eq!(ext, expected_ext, "扩展名应与 mime 一致");
        println!(
            "source={:?} -> cover={:?} ({} bytes, ext={})",
            source, written, len, ext
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
