#include "../patches/shared/retrokit_restricted_session.h"
#include <limits>

int main()
{
    retrokit::RestrictedSession casual;
    if (!casual.allowsStateOperation(true) || !casual.allowsSpeed(0.5)) return 1;
    casual.beginBoot();
    if (casual.request()) return 2;

    retrokit::RestrictedSession restricted;
    if (!restricted.request() || !restricted.restricted()) return 3;
    restricted.beginBoot();
    restricted.beginBoot(); // Restart does not unlock the runtime.
    if (!restricted.restricted() || restricted.request()) return 4;
    if (restricted.allowsStateOperation(true) || !restricted.allowsStateOperation(false)) return 5;
    if (restricted.allowsSpeed(0.5) || restricted.allowsSpeed(0.0) ||
        restricted.allowsSpeed(std::numeric_limits<double>::infinity()) ||
        restricted.allowsSpeed(std::numeric_limits<double>::quiet_NaN())) return 6;
    if (!restricted.allowsSpeed(1.0) || !restricted.allowsSpeed(2.0)) return 7;
    return 0;
}
