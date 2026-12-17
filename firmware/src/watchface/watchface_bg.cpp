#include "watchface_bg.h"
#include "watchface_manager.h"
#include "../wallpaper/wallpaper.h"
#include <stdlib.h>

/* 实现说明 (Stage 2 升级版):
 * 1. 快照优先分配到 8MB PSRAM（ps_malloc），节省珍贵的内部 SRAM。
 * 2. 逐槽采样文字区域局部亮度（_slotLum），避免全图平均亮度误判导致撞色。
 * 3. 保留纯背景无黑框遮罩风格，但绘制 1px 高对比度柔和描边，
 *    确保浅底黑字/深底白字在明暗交界或复杂图案上依然清晰锐利。 */

#define WF_BG_SLOTS 3

struct WfBgRect { int16_t x, y, w, h; bool used; };

static WfBgRect _rects[WF_BG_SLOTS];
static uint8_t* _snap[WF_BG_SLOTS] = { NULL, NULL, NULL };
static uint8_t  _slotLum[WF_BG_SLOTS] = { 0, 0, 0 };
static uint8_t  _brightness = 0;
static int      _activeSnapSlot = -1;

static uint8_t* allocSnapBuf(size_t bytes) {
    if (psramFound()) {
        uint8_t* p = (uint8_t*)ps_malloc(bytes);
        if (p) return p;
    }
    return (uint8_t*)malloc(bytes);
}

static uint8_t computeRegionLum(const uint16_t* pixels, size_t count) {
    if (!pixels || count == 0) return 0;
    uint32_t sum = 0;
    size_t sampled = 0;
    // 步长 4 采样兼顾精度与速度
    for (size_t i = 0; i < count; i += 4) {
        uint16_t c = pixels[i];
        uint32_t r = ((c >> 11) & 0x1F) * 255 / 31;
        uint32_t g = ((c >> 5) & 0x3F) * 255 / 63;
        uint32_t b = (c & 0x1F) * 255 / 31;
        sum += (r * 77 + g * 150 + b * 29) >> 8;
        sampled++;
    }
    return sampled > 0 ? (uint8_t)(sum / sampled) : 0;
}

void wf_bg_begin() {
    wallpaperSnapReset();
    for (int i = 0; i < WF_BG_SLOTS; i++) {
        if (_snap[i]) { free(_snap[i]); _snap[i] = NULL; }
        _rects[i].used = false;
        _slotLum[i] = 0;
    }
}

void wf_bg_registerRect(int slot, int16_t x, int16_t y, int16_t w, int16_t h) {
    if (slot < 0 || slot >= WF_BG_SLOTS) return;
    if (w <= 0 || h <= 0) return;
    _rects[slot].x = x; _rects[slot].y = y; _rects[slot].w = w; _rects[slot].h = h;
    _rects[slot].used = true;
}

void wf_bg_drawBackground(TFT_eSPI* tft) {
    if (wf_compactMode) {
        tft->fillScreen(TFT_BLACK);
        _brightness = 0;
        for (int i = 0; i < WF_BG_SLOTS; i++) _slotLum[i] = 0;
        return;
    }

    bool haveBg = wallpaperHas();
    if (haveBg) {
        wallpaperSnapReset();
        for (int i = 0; i < WF_BG_SLOTS; i++) {
            if (_snap[i]) { free(_snap[i]); _snap[i] = NULL; }
            if (!_rects[i].used) continue;
            size_t bytes = (size_t)_rects[i].w * _rects[i].h * 2;
            _snap[i] = allocSnapBuf(bytes);
            if (!_snap[i]) {
                _rects[i].used = false;
                Serial.printf("[WF] slot%d snapshot OOM\n", i);
                continue;
            }
            memset(_snap[i], 0, bytes);
            wallpaperSnapSet(i, _rects[i].x, _rects[i].y, _rects[i].w, _rects[i].h, (uint16_t*)_snap[i]);
        }
        wallpaperDraw(tft);
        _brightness = wallpaperGetBrightness();
        for (int i = 0; i < WF_BG_SLOTS; i++) {
            if (_rects[i].used && !wallpaperSnapCaptured(i)) {
                free(_snap[i]); _snap[i] = NULL;
                _rects[i].used = false;
                _slotLum[i] = _brightness;
            } else if (_rects[i].used && _snap[i]) {
                _slotLum[i] = computeRegionLum((const uint16_t*)_snap[i], (size_t)_rects[i].w * _rects[i].h);
            }
        }
    } else {
        tft->fillScreen(TFT_BLACK);
        _brightness = 0;
        for (int i = 0; i < WF_BG_SLOTS; i++) _slotLum[i] = 0;
    }
}

void wf_bg_restoreRect(TFT_eSPI* tft, int slot) {
    if (slot < 0 || slot >= WF_BG_SLOTS) return;
    if (!_rects[slot].used) return;
    if (_snap[slot]) {
        int16_t rx = _rects[slot].x, ry = _rects[slot].y;
        int16_t rw = _rects[slot].w, rh = _rects[slot].h;
        tft->pushImage(rx, ry, rw, rh, (uint16_t*)_snap[slot]);
    } else {
        tft->fillRect(_rects[slot].x, _rects[slot].y, _rects[slot].w, _rects[slot].h, TFT_BLACK);
    }
}

uint16_t wf_bg_fgColor() {
    return (_brightness > 140) ? TFT_BLACK : TFT_WHITE;
}

static uint16_t slotFgColor(int slot) {
    if (slot >= 0 && slot < WF_BG_SLOTS && _snap[slot]) {
        return (_slotLum[slot] > 140) ? TFT_BLACK : TFT_WHITE;
    }
    return wf_bg_fgColor();
}

static uint16_t slotStrokeColor(int slot) {
    return (slotFgColor(slot) == TFT_WHITE) ? 0x0841 : TFT_WHITE;
}

static uint16_t readClampedPixel(int slot, uint16_t x, uint16_t y) {
    int16_t rx = _rects[slot].x, ry = _rects[slot].y;
    int16_t rw = _rects[slot].w, rh = _rects[slot].h;
    int32_t cx = (int32_t)x;
    int32_t cy = (int32_t)y;
    if (cx < rx) cx = rx;
    else if (cx >= rx + rw) cx = rx + rw - 1;
    if (cy < ry) cy = ry;
    else if (cy >= ry + rh) cy = ry + rh - 1;
    return ((uint16_t*)_snap[slot])[(cy - ry) * rw + (cx - rx)];
}

static uint16_t wf_bg_getColor(uint16_t x, uint16_t y) {
    if (_activeSnapSlot >= 0 && _activeSnapSlot < WF_BG_SLOTS && _snap[_activeSnapSlot]) {
        return readClampedPixel(_activeSnapSlot, x, y);
    }
    for (int i = 0; i < WF_BG_SLOTS; i++) {
        if (_rects[i].used && _snap[i]) {
            int16_t rx = _rects[i].x, ry = _rects[i].y;
            if (x >= rx && x < (uint16_t)(rx + _rects[i].w) &&
                y >= ry && y < (uint16_t)(ry + _rects[i].h)) {
                return ((uint16_t*)_snap[i])[(y - ry) * _rects[i].w + (x - rx)];
            }
        }
    }
    return 0x0000;
}

static void drawOutlinedString(TFT_eSPI* tft, const char* str, int16_t x, int16_t y, uint16_t fg, uint16_t stroke) {
    tft->setTextColor(stroke);
    tft->drawString(str, x - 1, y, 1);
    tft->drawString(str, x + 1, y, 1);
    tft->drawString(str, x, y - 1, 1);
    tft->drawString(str, x, y + 1, 1);
    tft->setTextColor(fg);
    tft->drawString(str, x, y, 1);
}

void wf_bg_drawTextOver(TFT_eSPI* tft, int slot, const char* str, int16_t x, int16_t y) {
    if (slot < 0 || slot >= WF_BG_SLOTS) return;
    if (!_rects[slot].used) return;
    uint16_t fg = slotFgColor(slot);
    uint16_t stroke = slotStrokeColor(slot);
    if (_snap[slot]) {
        _activeSnapSlot = slot;
        tft->setCallback(wf_bg_getColor);
        drawOutlinedString(tft, str, x, y, fg, stroke);
        tft->setCallback(nullptr);
        _activeSnapSlot = -1;
    } else if (wallpaperHas() && !wf_compactMode) {
        drawOutlinedString(tft, str, x, y, fg, stroke);
    } else {
        tft->setTextColor(fg);
        tft->drawString(str, x, y, 1);
    }
}

void wf_bg_drawText(TFT_eSPI* tft, int slot, const char* str, int16_t x, int16_t y) {
    if (slot < 0 || slot >= WF_BG_SLOTS) return;
    if (!_rects[slot].used) return;
    uint16_t fg = slotFgColor(slot);
    uint16_t stroke = slotStrokeColor(slot);

    if (!_snap[slot]) {
        if (!wallpaperHas() || wf_compactMode) {
            tft->fillRect(_rects[slot].x, _rects[slot].y, _rects[slot].w, _rects[slot].h, TFT_BLACK);
            tft->setTextColor(fg, TFT_BLACK);
            tft->drawString(str, x, y, 1);
        } else {
            drawOutlinedString(tft, str, x, y, fg, stroke);
        }
        return;
    }

    int16_t rx = _rects[slot].x, ry = _rects[slot].y;
    int16_t rw = _rects[slot].w, rh = _rects[slot].h;
    tft->pushImage(rx, ry, rw, rh, (uint16_t*)_snap[slot]);
    _activeSnapSlot = slot;
    tft->setCallback(wf_bg_getColor);
    drawOutlinedString(tft, str, x, y, fg, stroke);
    tft->setCallback(nullptr);
    _activeSnapSlot = -1;
}
