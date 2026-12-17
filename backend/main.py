import io
import math
import os
import tempfile
from datetime import datetime

import joblib
import librosa
import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from scipy.signal import butter, correlate, sosfilt

# ================================================================
# CONFIGURATION
# ================================================================

SAMPLE_RATE = 16000
DURATION = 5
N_MELS = 64
N_FFT = 1024
HOP_LENGTH = 256
CLASSES = ["car", "heavy_vehicle", "motorcycle"]

MODEL_PATH = os.path.join(os.path.dirname(__file__), "model.joblib")
rf_model = joblib.load(MODEL_PATH)

LIVE_EVENTS_LOG = []

MASS_RISK_MULTIPLIER = {
    "motorcycle": 1.0,
    "car": 1.15,
    "heavy_vehicle": 1.40,
}

# ================================================================
# AUDIO & FEATURE HELPERS
# ================================================================

def prepare_fixed_audio(audio):
    target_length = SAMPLE_RATE * DURATION
    if len(audio) > target_length:
        start = (len(audio) - target_length) // 2
        audio = audio[start:start + target_length]
    elif len(audio) < target_length:
        audio = np.pad(audio, (0, target_length - len(audio)))
    return audio.astype(np.float32)


def extract_features(audio):
    audio = prepare_fixed_audio(audio)
    mel = librosa.feature.melspectrogram(
        y=audio,
        sr=SAMPLE_RATE,
        n_fft=N_FFT,
        hop_length=HOP_LENGTH,
        n_mels=N_MELS,
    )
    mel_db = librosa.power_to_db(mel, ref=np.max)
    mel_db = (mel_db - np.mean(mel_db)) / (np.std(mel_db) + 1e-6)
    return mel_db.astype(np.float32)


def mel_to_tabular(X_mel):
    S = X_mel[..., 0]
    mean_bands = np.mean(S, axis=2)
    std_bands = np.std(S, axis=2)
    max_bands = np.max(S, axis=2)
    p90_bands = np.percentile(S, 90, axis=2)
    delta = np.mean(np.abs(np.diff(S, axis=2)), axis=2)
    return np.hstack([mean_bands, std_bands, max_bands, p90_bands, delta])


def decode_uploaded_audio(audio_bytes, filename="upload.wav"):
    try:
        audio, sr = sf.read(io.BytesIO(audio_bytes), dtype="float32")
        if audio.ndim == 2:
            audio = np.mean(audio, axis=1)
        if sr != SAMPLE_RATE:
            audio = librosa.resample(audio, orig_sr=sr, target_sr=SAMPLE_RATE)
    except Exception:
        ext = os.path.splitext(filename)[1] or ".tmp"
        with tempfile.NamedTemporaryFile(suffix=ext, delete=True) as tmp:
            tmp.write(audio_bytes)
            tmp.flush()
            audio, _ = librosa.load(tmp.name, sr=SAMPLE_RATE, mono=True)

    audio = np.asarray(audio, dtype=np.float32)
    if audio.size == 0 or not np.all(np.isfinite(audio)):
        raise ValueError("Uploaded audio is empty or contains invalid values.")
    return audio


def apply_road_bandpass(audio, lowcut=100.0, highcut=2000.0, order=4):
    nyq = 0.5 * SAMPLE_RATE
    sos = butter(order, [lowcut / nyq, highcut / nyq], btype="band", output="sos")
    return sosfilt(sos, audio).astype(np.float32)


def classify_audio(audio):
    feature = extract_features(audio)
    tab_feat = mel_to_tabular(feature[np.newaxis, ..., np.newaxis])
    probabilities = rf_model.predict_proba(tab_feat)[0]
    index = int(np.argmax(probabilities))
    spec_preview = feature[::2, ::5].round(3).tolist()

    return {
        "vehicle_type": CLASSES[index],
        "confidence": round(float(probabilities[index]), 4),
        "probabilities": {
            CLASSES[i]: round(float(probabilities[i]), 4) for i in range(3)
        },
        "spectrogram_preview": spec_preview,
    }


def compute_envelope(audio, frame_length=1024, hop=160):
    filtered = apply_road_bandpass(audio)
    rms = librosa.feature.rms(y=filtered, frame_length=frame_length, hop_length=hop)[0]
    envelope = np.convolve(rms, np.ones(7) / 7, mode="same")
    norm_env = (envelope - np.mean(envelope)) / (np.std(envelope) + 1e-8)
    return envelope, norm_env, hop


def estimate_speed(audio1, audio2, distance_m):
    if distance_m <= 0:
        raise ValueError("Microphone spacing (distance_m) must be positive.")
    if len(audio1) < SAMPLE_RATE or len(audio2) < SAMPLE_RATE:
        raise ValueError("Recordings must be at least 1.0 second long.")

    env1, norm1, hop = compute_envelope(audio1)
    env2, norm2, _ = compute_envelope(audio2)

    corr = correlate(norm2, norm1, mode="full")
    lags = np.arange(-len(norm1) + 1, len(norm2))

    min_delay_sec = distance_m / (180.0 / 3.6)
    max_delay_sec = distance_m / (15.0 / 3.6)
    lag_times = lags * hop / SAMPLE_RATE

    valid_mask = (lag_times >= min_delay_sec) & (lag_times <= max_delay_sec)
    if not np.any(valid_mask):
        raise ValueError("No physically valid speed window found for given mic distance.")

    valid_corr = np.where(valid_mask, corr, -np.inf)
    best_idx = int(np.argmax(valid_corr))
    delta = float(lag_times[best_idx])

    snr1 = float(np.max(env1) / (np.median(env1) + 1e-8))
    snr2 = float(np.max(env2) / (np.median(env2) + 1e-8))
    min_snr = min(snr1, snr2)
    corr_strength = float(corr[best_idx] / (len(norm1) + 1e-8))

    failure_flags = []
    if min_snr < 2.2:
        failure_flags.append("LOW_SNR_NOISE_FLOOR (Possible heavy rain/wind masking)")
    if corr_strength < 0.35:
        failure_flags.append("LOW_CORRELATION_CONFIDENCE (Possible overlapping multi-vehicle pass)")

    speed_ms = distance_m / delta
    speed_kmph = speed_ms * 3.6

    return {
        "speed_kmph": round(float(speed_kmph), 2),
        "speed_ms": round(float(speed_ms), 2),
        "distance_m": float(distance_m),
        "time_difference_seconds": round(delta, 4),
        "mic1_peak_time": round(float(np.argmax(env1) * hop / SAMPLE_RATE), 4),
        "mic2_peak_time": round(float(np.argmax(env2) * hop / SAMPLE_RATE), 4),
        "energy_quality_ratio": round(min_snr, 2),
        "correlation_confidence": round(corr_strength, 3),
        "reliability_status": "RELIABLE" if not failure_flags else "DEGRADED_CONDITION",
        "failure_flags": failure_flags,
        "envelopes_preview": {
            "mic1": np.round(env1[::4], 4).tolist(),
            "mic2": np.round(env2[::4], 4).tolist(),
            "time_step_sec": round((hop * 4) / SAMPLE_RATE, 4),
        },
    }


def assess_risk(speed_kmph, speed_limit_kmph, vehicle_type="car", beacon_distance_m=180.0):
    if speed_limit_kmph <= 0:
        raise ValueError("Speed limit must be positive.")

    raw_excess = speed_kmph - speed_limit_kmph
    multiplier = MASS_RISK_MULTIPLIER.get(vehicle_type, 1.0)
    effective_excess = raw_excess * multiplier

    if raw_excess <= 0:
        risk = "NORMAL"
    elif effective_excess <= 12:
        risk = "LOW"
    elif effective_excess <= 25:
        risk = "MEDIUM"
    else:
        risk = "HIGH"

    speed_ms = max(speed_kmph / 3.6, 0.1)
    eta_to_crossing_sec = round(beacon_distance_m / speed_ms, 1)
    trigger_beacon = bool(raw_excess > 0)

    return {
        "estimated_speed_kmph": round(speed_kmph, 2),
        "speed_limit_kmph": speed_limit_kmph,
        "raw_excess_kmph": round(float(raw_excess), 2),
        "vehicle_mass_multiplier": multiplier,
        "effective_risk_excess_kmph": round(float(effective_excess), 2),
        "risk_level": risk,
        "village_beacon": {
            "triggered": trigger_beacon,
            "beacon_distance_m": beacon_distance_m,
            "eta_seconds": eta_to_crossing_sec,
            "alert_message": (
                f"WARNING: Overspeeding {vehicle_type.replace('_', ' ')} "
                f"approaching crossing in {eta_to_crossing_sec}s ({round(speed_kmph)} km/h)"
                if trigger_beacon
                else "CLEAR: Traffic within safe speed threshold"
            ),
        },
    }


def project_gps_ahead(lat, lon, distance_m=180.0, bearing_deg=45.0):
    R = 6371000.0
    lat1 = math.radians(lat)
    lon1 = math.radians(lon)
    brng = math.radians(bearing_deg)
    d_div_r = distance_m / R

    lat2 = math.asin(
        math.sin(lat1) * math.cos(d_div_r)
        + math.cos(lat1) * math.sin(d_div_r) * math.cos(brng)
    )
    lon2 = lon1 + math.atan2(
        math.sin(brng) * math.sin(d_div_r) * math.cos(lat1),
        math.cos(d_div_r) - math.sin(lat1) * math.sin(lat2),
    )
    return [round(math.degrees(lat2), 6), round(math.degrees(lon2), 6)]


# ================================================================
# FASTAPI APP & ROUTES
# ================================================================

app = FastAPI(
    title="AcousticGuard API",
    description="Dual-Mic Acoustic Speed Enforcement, Vehicle Classification & Village Crossing Beacon",
    version="2.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
def home():
    return {
        "project": "AcousticGuard",
        "version": "2.0",
        "status": "running",
        "model": "RandomForestClassifier (balanced_subsample)",
    }


@app.get("/health")
def health():
    return {"status": "healthy", "model_loaded": True, "classes": CLASSES}


@app.get("/classes")
def get_classes():
    return {"classes": CLASSES}


@app.get("/events")
def get_events():
    return {
        "total_logged": len(LIVE_EVENTS_LOG),
        "overspeed_count": sum(1 for e in LIVE_EVENTS_LOG if e["overspeed"]),
        "events": LIVE_EVENTS_LOG[-25:][::-1],
    }


@app.post("/predict-audio")
async def predict_audio(file: UploadFile = File(...)):
    try:
        data = await file.read()
        audio = decode_uploaded_audio(data, file.filename or "audio.wav")
        return {
            "project": "AcousticGuard",
            "classification": classify_audio(audio),
            "speed_kmph": None,
            "risk_status": "SINGLE_MIC_ONLY",
        }
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/estimate-speed")
async def speed_endpoint(
    mic1: UploadFile = File(...),
    mic2: UploadFile = File(...),
    distance_m: float = Form(2.0),
):
    try:
        data1 = await mic1.read()
        data2 = await mic2.read()
        audio1 = decode_uploaded_audio(data1, mic1.filename or "mic1.wav")
        audio2 = decode_uploaded_audio(data2, mic2.filename or "mic2.wav")
        return estimate_speed(audio1, audio2, distance_m)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/analyze-pair")
async def analyze_pair(
    mic1: UploadFile = File(...),
    mic2: UploadFile = File(...),
    distance_m: float = Form(2.0),
    speed_limit_kmph: float = Form(40.0),
    beacon_distance_m: float = Form(180.0),
):
    try:
        data1 = await mic1.read()
        data2 = await mic2.read()
        audio1 = decode_uploaded_audio(data1, mic1.filename or "mic1.wav")
        audio2 = decode_uploaded_audio(data2, mic2.filename or "mic2.wav")

        classification = classify_audio(audio1)
        speed = estimate_speed(audio1, audio2, distance_m)
        risk = assess_risk(
            speed["speed_kmph"],
            speed_limit_kmph,
            vehicle_type=classification["vehicle_type"],
            beacon_distance_m=beacon_distance_m,
        )

        return {
            "project": "AcousticGuard",
            "classification": classification,
            "speed_estimation": speed,
            "risk_assessment": risk,
        }
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/analyze-corridor")
async def analyze_corridor(
    mic1: UploadFile = File(...),
    mic2: UploadFile = File(...),
    location_name: str = Form("Custom Highway Checkpoint"),
    sensor_lat: float = Form(20.5937),
    sensor_lon: float = Form(78.9629),
    bearing_deg: float = Form(45.0),
    distance_m: float = Form(2.0),
    speed_limit_kmph: float = Form(40.0),
    beacon_distance_m: float = Form(180.0),
):
    try:
        data1 = await mic1.read()
        data2 = await mic2.read()
        audio1 = decode_uploaded_audio(data1, mic1.filename or "mic1.wav")
        audio2 = decode_uploaded_audio(data2, mic2.filename or "mic2.wav")

        classification = classify_audio(audio1)
        speed = estimate_speed(audio1, audio2, distance_m)
        risk = assess_risk(
            speed["speed_kmph"],
            speed_limit_kmph,
            vehicle_type=classification["vehicle_type"],
            beacon_distance_m=beacon_distance_m,
        )

        beacon_coords = project_gps_ahead(
            sensor_lat, sensor_lon, beacon_distance_m, bearing_deg
        )

        corridor_info = {
            "name": location_name,
            "speed_limit_kmph": speed_limit_kmph,
            "sensor_coords": [round(sensor_lat, 6), round(sensor_lon, 6)],
            "beacon_coords": beacon_coords,
            "beacon_distance_m": beacon_distance_m,
        }

        event_record = {
            "timestamp": datetime.now().strftime("%H:%M:%S"),
            "location_name": location_name,
            "sensor_coords": corridor_info["sensor_coords"],
            "beacon_coords": beacon_coords,
            "vehicle_type": classification["vehicle_type"],
            "confidence": classification["confidence"],
            "speed_kmph": speed["speed_kmph"],
            "speed_limit_kmph": speed_limit_kmph,
            "overspeed": risk["village_beacon"]["triggered"],
            "risk_level": risk["risk_level"],
            "eta_seconds": risk["village_beacon"]["eta_seconds"],
        }
        LIVE_EVENTS_LOG.append(event_record)

        return {
            "project": "AcousticGuard",
            "corridor": corridor_info,
            "classification": classification,
            "speed_estimation": speed,
            "risk_assessment": risk,
            "logged_event": event_record,
        }
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/stress-test")
async def stress_test(
    file: UploadFile = File(...),
    simulated_speed_kmph: float = Form(75.0),
    distance_m: float = Form(2.0),
    noise_level: float = Form(0.05),
):
    try:
        data = await file.read()
        base_audio = decode_uploaded_audio(data, file.filename or "test.wav")

        true_delay_sec = distance_m / (simulated_speed_kmph / 3.6)
        delay_samples = int(round(true_delay_sec * SAMPLE_RATE))

        rng = np.random.default_rng(42)
        mic1_sim = base_audio + rng.normal(0, noise_level, size=len(base_audio)).astype(np.float32)
        mic2_shifted = np.pad(base_audio, (delay_samples, 0))[:len(base_audio)]
        mic2_sim = mic2_shifted + rng.normal(0, noise_level, size=len(base_audio)).astype(np.float32)

        classification = classify_audio(mic1_sim)
        speed_res = estimate_speed(mic1_sim, mic2_sim, distance_m)
        abs_error = abs(speed_res["speed_kmph"] - simulated_speed_kmph)
        pct_error = (abs_error / simulated_speed_kmph) * 100.0

        return {
            "ground_truth_speed_kmph": simulated_speed_kmph,
            "estimated_speed_kmph": speed_res["speed_kmph"],
            "absolute_error_kmph": round(abs_error, 2),
            "percentage_error": round(pct_error, 2),
            "injected_noise_std": noise_level,
            "reliability_status": speed_res["reliability_status"],
            "failure_flags": speed_res["failure_flags"],
            "classification": classification,
        }
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))