# AcousticGuard-AI
# 🎧 AcousticGuard – AI-Powered Acoustic Road Safety System

**Detect. Assess. Alert. Prevent.**

🌐 **Live Deployment:** https://acousticguard-theta.vercel.app/

## 🚀 About the Project

AcousticGuard is an AI-powered, camera-free road safety concept designed to identify potentially dangerous vehicles approaching rural road blackspots, blind curves and unmarked crossings.

The proposed system uses roadside acoustic sensors and machine learning to classify vehicles, assess potential speeding risks and generate early warnings for drivers and pedestrians.

Our goal is to make road safety monitoring more affordable and accessible, particularly in areas where conventional camera-based infrastructure is difficult to deploy.

## 🎯 Problem We Address

- Blind curves and poorly marked rural intersections increase collision risks.
- High-speed vehicles threaten pedestrians, cyclists and motorcyclists.
- CCTV and radar-based monitoring can be expensive to deploy across remote roads.
- Existing monitoring infrastructure may face visibility limitations in adverse weather and nighttime conditions.

## 💡 Key Features

- **AI Vehicle Classification:** Identifies vehicle categories such as motorcycles, cars and heavy vehicles from audio.
- **Acoustic Monitoring:** Analyses roadside traffic audio and visualises sound activity.
- **Speed and Risk Assessment:** Proposed dual-microphone speed estimation and road-specific risk evaluation.
- **Early Warning System:** Demonstrates warning beacon activation for potentially dangerous traffic conditions.
- **Interactive Deployment Map:** Visualises proposed sensor locations, warning beacons and deployment corridors.
- **Risk Monitoring Dashboard:** Displays risk indicators, vehicle activity and incident information.
- **Stress-Test Mode:** Supports simulated traffic scenarios for prototype testing.

## ⚙️ How It Works

1. Roadside audio input
2. Audio processing and feature extraction
3. AI-based vehicle classification
4. Speed estimation and risk assessment
5. Early warning generation
6. Dashboard monitoring and event logging

## 🧠 Technology Stack

| Component | Technologies |
|---|---|
| Programming | Python, JavaScript |
| AI / ML | TensorFlow, CNN |
| Audio Processing | Librosa, NumPy, SciPy |
| Backend | FastAPI |
| Frontend | React, Vite, Tailwind CSS |
| Mapping | React Leaflet, OpenStreetMap |
| Visualisation | Recharts |
| Deployment | Vercel |

## 🗺️ Deployment Demonstration

The interactive dashboard demonstrates a proposed deployment environment, including virtual dual-microphone sensor positions, warning beacon locations and road-risk visualisation.

**Live Website:** https://acousticguard-theta.vercel.app/

## 🔬 Prototype Status and Limitations

- The current hackathon prototype is software-based and does not require physical roadside hardware.
- Microphone markers and warning beacons represent proposed or simulated deployment locations.
- Vehicle classification can be tested using available real-world traffic audio recordings.
- Dual-microphone speed estimation requires suitable synchronised recordings, calibration and validation before operational use.
- Simulated alerts must be distinguished from real sensor-generated events.

## 🌱 Future Scope

- Physical dual-microphone sensor integration.
- Field calibration and real-world speed validation.
- Solar-powered roadside warning beacons.
- Improved vehicle detection under noisy traffic conditions.
- Integration with traffic authorities and road-management systems.
- Expansion to rural highways and accident-prone road corridors.

## 🎯 Vision

To develop an affordable, intelligent and camera-free road safety network that helps identify potential traffic risks and provides timely warnings before accidents occur.

---

**AcousticGuard – Making Roads Safer Through Acoustic Intelligence.**
