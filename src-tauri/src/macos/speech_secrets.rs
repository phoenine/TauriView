// macOS Keychain storage for the optional custom TTS API Key.
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};

const KEYCHAIN_SERVICE: &str = "com.tauriview.reader.tts";
const KEYCHAIN_ACCOUNT: &str = "api-key";
const MAX_KEY_BYTES: usize = 4096;
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

fn validate_key(value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err("API Key 不能为空。".into());
    }
    if value.len() > MAX_KEY_BYTES {
        return Err("API Key 过长。".into());
    }
    if value
        .chars()
        .any(|ch| ch == '\0' || ch == '\n' || ch == '\r')
    {
        return Err("API Key 包含无效字符。".into());
    }
    Ok(())
}

fn describe_error(action: &str, code: i32) -> String {
    format!("{action} macOS 钥匙串失败（错误码 {code}）")
}

#[tauri::command]
pub fn speech_api_key_get() -> Result<Option<String>, String> {
    match get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(text) if text.is_empty() => Ok(None),
            Ok(text) => Ok(Some(text)),
            Err(_) => Err("钥匙串中的 API Key 编码无效。".into()),
        },
        Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
        Err(err) => Err(describe_error("读取", err.code())),
    }
}

#[tauri::command]
pub fn speech_api_key_set(value: String) -> Result<(), String> {
    validate_key(&value)?;
    set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, value.as_bytes())
        .map_err(|err| describe_error("写入", err.code()))
}

#[tauri::command]
pub fn speech_api_key_delete() -> Result<(), String> {
    match delete_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
        Ok(()) => Ok(()),
        Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
        Err(err) => Err(describe_error("清理", err.code())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_api_key_payloads_without_touching_keychain() {
        assert!(validate_key("sk-test-123").is_ok());
        assert!(validate_key("").is_err());
        assert!(validate_key(&"a".repeat(MAX_KEY_BYTES + 1)).is_err());
        assert!(validate_key("line\nbreak").is_err());
        assert!(validate_key("nul\0byte").is_err());
    }
}
