#include "zelda_game.h"

#include <fstream>
#include <iterator>

int main(int argc, char** argv) {
    if (argc != 3) return 1;
    std::ifstream input(argv[1], std::ios::binary);
    const std::vector<uint8_t> rom{std::istreambuf_iterator<char>(input), {}};
    const auto data = zelda64::decompress_sf64(rom);
    if (data.empty()) return 1;
    std::ofstream output(argv[2], std::ios::binary);
    return !output.write(reinterpret_cast<const char*>(data.data()), data.size()).flush();
}
