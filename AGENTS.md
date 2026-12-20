# AGENTS.md

## 1. Project Overview
- Describe the hackathon project and its objectives.
- The project uses a RUA-controlled SO-101 robotic arm.
- Current exploration: Picking up and rearranging boxes to form shapes.
- Distinguish existing functionality from planned features.

## 2. System Architecture
- Client: Web dashboard, camera feeds and user interaction.
- Controller: TypeScript-based robot control and motion management.
- RUA: Robot communication and control interfaces.
- Hardware: SO-101 robotic arm and gripper.
- Tests: Simulation and visual feedback assessment.

## 3. Repository Structure
- Explain the purpose of major directories.
- Identify entry points and important source files.
- Avoid modifying dependencies or generated files unnecessarily.

## 4. Development Guidelines
- Follow existing project conventions and architecture.
- Reuse existing RUA interfaces and utilities.
- Keep client, controller and hardware logic modular.
- Avoid introducing unnecessary dependencies.
- Document significant implementation decisions.

## 5. Robot Safety
- Never assume robot movement commands are safe.
- Verify movement limits and workspace constraints.
- Test in simulation where possible before physical execution.
- Handle communication failures and emergency stops appropriately.

## 6. Testing
- Run relevant existing tests before and after changes.
- Add tests for new functionality.
- Distinguish simulated results from physical hardware validation.

## 7. Documentation
- Update README and relevant docs when architecture changes.
- Document setup instructions and dependencies.
- Mark unverified assumptions as TBD.

## 8. Current Development Priorities
- Understand existing robot-control capabilities.
- Explore reliable box detection and manipulation.
- Investigate shape formation and placement.
- Explore visual feedback for verifying completed arrangements.
