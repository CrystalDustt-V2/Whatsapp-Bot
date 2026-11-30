import { commandRegistry } from '../core/command-registry';
import type { Command } from '../types';
import AboutCommand from './about';
import AiCommand from './ai';
import { AnonymousCommands } from './anonymous';
import Base64Command from './base64';
import CommandSearchCommand from './command-search';
import { CoreExtraCommands } from './core-extra';
import { EconomyCommands } from './economy';
import {
    answer,
    coinflip,
    compatibility,
    dare,
    dice,
    fact,
    guessword,
    joke,
    mathquiz,
    meme,
    pickupline,
    quote,
    roast,
    ship,
    skipquiz,
    spin,
    trivia,
    truth,
    wouldyourather,
} from './fun';
import {
    AdminListCommand,
    ClearWarningsCommand,
    DeleteMessageCommand,
    DemoteCommand,
    GroupInfoCommand,
    GroupLinkCommand,
    GroupModeCommand,
    GroupStatsCommand,
    KickCommand,
    MemberListCommand,
    PromoteCommand,
    ResetLinkCommand,
    SetDescriptionCommand,
    SetSubjectCommand,
    TagAllCommand,
    UnwarnCommand,
    WarnCommand,
    WarningsCommand,
} from './group';
import { MultiPollCommand, PollCommand } from './group-polls';
import HelpCommand from './help';
import { IslamicCommands } from './islamic';
import { MarketplaceCommands } from './marketplace';
import {
    bassboost,
    blur,
    brightness,
    compressaudio,
    compressimage,
    contrast,
    denoise,
    echo,
    enhance,
    extractaudio,
    flip,
    grayscale,
    metadata,
    nightcore,
    pixelate,
    removemeta,
    resize,
    reverb,
    rotate,
    saturation,
    sepia,
    sharpen,
    toaudio,
    toimage,
    tojpg,
    tomp3,
    toogg,
    topng,
    towav,
    towebp,
    trimvideo,
    videogif,
    videospeed,
    vocalremover,
} from './media';
import MenuCommand from './menu';
import {
    NewgroundsCommand,
    PlayCommand,
    SoundCloudCommand,
    SpotifyCommand,
    YouTubeCommand,
    YouTubeVideoCommand,
} from './music';
import { PackCommands } from './packs';
import PingCommand from './ping';
import { SearchCommands } from './search';
import { SocialCommands } from './social';
import StickerCommand from './sticker';
import { BlackAndWhiteStickerCommand as bwsticker } from './sticker/bwsticker';
import { CartoonStickerCommand as cartoonsticker } from './sticker/cartoonsticker';
import { StickerRevertCommand as srevert } from './sticker/convert';
import { GlitchStickerCommand as glitchsticker } from './sticker/glitchsticker';
import {
    MemeStickerCommand as memesticker,
    QuoteStickerCommand as quotesticker,
    StickerTextCommand as stext,
} from './sticker/meme';
import { SbratStickerCommand as sbrat } from './sticker/sbrat';
import { SepiaStickerCommand as sepiasticker } from './sticker/sepiasticker';
import { SoundStickerCommand as ssticker } from './sticker/sound';
import {
    BorderStickerCommand as bordersticker,
    CircleStickerCommand as circlesticker,
    RoundedStickerCommand as roundedsticker,
} from './sticker/shape';
import { UrlStickerCommand as urlsticker } from './sticker/url';
import { VintageStickerCommand as vintagesticker } from './sticker/vintagesticker';
import { TikTokAudioCommand, TikTokCommand } from './tiktok';
import UptimeCommand from './uptime';
import {
    binary,
    calc,
    charinfo,
    codesnippet,
    color,
    countdown,
    currency,
    dedupe,
    deleted,
    dictionary,
    dns,
    download,
    element,
    extracturls,
    fakeid,
    fancy,
    formula,
    hash,
    headers,
    htmlescape,
    htmlunescape,
    httpcheck,
    iplookup,
    json,
    lorem,
    morse,
    nickname,
    ocr,
    password,
    physics,
    portcheck,
    qr,
    qrread,
    remind,
    renamefile,
    reverse,
    rot13,
    shorturl,
    sortlines,
    stt,
    textcase,
    timestamp,
    translate,
    tts,
    unit,
    upside,
    urldecode,
    urlencode,
    useragent,
    uuid,
    viewonce,
    whois,
    wordcount,
} from './utility';

function hidden(command: Command): Command {
  return { ...command, hidden: true };
}

export function loadCommands(): void {
  commandRegistry.register(PingCommand);
  commandRegistry.register(HelpCommand);
  commandRegistry.register(MenuCommand);
  commandRegistry.register(CommandSearchCommand);
  commandRegistry.register(AiCommand);
  commandRegistry.register(UptimeCommand);
  commandRegistry.register(AboutCommand);
  for (const command of CoreExtraCommands) {
    commandRegistry.register(command);
  }
  commandRegistry.register(StickerCommand);
  commandRegistry.register(ssticker);
  commandRegistry.register(Base64Command);
  commandRegistry.register(GroupInfoCommand);
  commandRegistry.register(PollCommand);
  commandRegistry.register(MultiPollCommand);
  commandRegistry.register(AdminListCommand);
  commandRegistry.register(MemberListCommand);
  commandRegistry.register(GroupStatsCommand);
  commandRegistry.register(KickCommand);
  commandRegistry.register(PromoteCommand);
  commandRegistry.register(DemoteCommand);
  commandRegistry.register(GroupModeCommand);
  commandRegistry.register(GroupLinkCommand);
  commandRegistry.register(ResetLinkCommand);
  commandRegistry.register(SetSubjectCommand);
  commandRegistry.register(SetDescriptionCommand);
  commandRegistry.register(DeleteMessageCommand);
  commandRegistry.register(WarnCommand);
  commandRegistry.register(UnwarnCommand);
  commandRegistry.register(WarningsCommand);
  commandRegistry.register(ClearWarningsCommand);
  commandRegistry.register(TagAllCommand);
  for (const command of SearchCommands) {
    commandRegistry.register(command);
  }
  for (const command of SocialCommands) {
    commandRegistry.register(command);
  }
  for (const command of IslamicCommands) {
    commandRegistry.register(command);
  }
  for (const command of EconomyCommands) {
    commandRegistry.register(command);
  }
  for (const command of MarketplaceCommands) {
    commandRegistry.register(command);
  }
  for (const command of AnonymousCommands) {
    commandRegistry.register(command);
  }
  for (const command of PackCommands) {
    commandRegistry.register(command);
  }
  commandRegistry.register(TikTokCommand);
  commandRegistry.register(TikTokAudioCommand);
  commandRegistry.register(PlayCommand);
  commandRegistry.register(YouTubeCommand);
  commandRegistry.register(YouTubeVideoCommand);
  commandRegistry.register(SpotifyCommand);
  commandRegistry.register(SoundCloudCommand);
  commandRegistry.register(NewgroundsCommand);
  commandRegistry.register(reverse);
  commandRegistry.register(fancy);
  commandRegistry.register(morse);
  commandRegistry.register(binary);
  commandRegistry.register(urlencode);
  commandRegistry.register(urldecode);
  commandRegistry.register(password);
  commandRegistry.register(deleted);
  commandRegistry.register(viewonce);
  commandRegistry.register(qr);
  commandRegistry.register(qrread);
  commandRegistry.register(ocr);
  commandRegistry.register(stt);
  commandRegistry.register(upside);
  commandRegistry.register(nickname);
  commandRegistry.register(fakeid);
  commandRegistry.register(color);
  commandRegistry.register(countdown);
  commandRegistry.register(remind);
  commandRegistry.register(unit);
  commandRegistry.register(calc);
  commandRegistry.register(dictionary);
  commandRegistry.register(element);
  commandRegistry.register(formula);
  commandRegistry.register(physics);
  commandRegistry.register(currency);
  commandRegistry.register(useragent);
  commandRegistry.register(shorturl);
  commandRegistry.register(renamefile);
  commandRegistry.register(download);
  commandRegistry.register(tts);
  commandRegistry.register(translate);
  commandRegistry.register(textcase);
  commandRegistry.register(wordcount);
  commandRegistry.register(codesnippet);
  commandRegistry.register(uuid);
  commandRegistry.register(hash);
  commandRegistry.register(json);
  commandRegistry.register(timestamp);
  commandRegistry.register(sortlines);
  commandRegistry.register(dedupe);
  commandRegistry.register(extracturls);
  commandRegistry.register(rot13);
  commandRegistry.register(htmlescape);
  commandRegistry.register(htmlunescape);
  commandRegistry.register(lorem);
  commandRegistry.register(charinfo);
  commandRegistry.register(iplookup);
  commandRegistry.register(dns);
  commandRegistry.register(httpcheck);
  commandRegistry.register(portcheck);
  commandRegistry.register(headers);
  commandRegistry.register(whois);
  commandRegistry.register(joke);
  commandRegistry.register(quote);
  commandRegistry.register(meme);
  commandRegistry.register(pickupline);
  commandRegistry.register(fact);
  commandRegistry.register(truth);
  commandRegistry.register(dare);
  commandRegistry.register(wouldyourather);
  commandRegistry.register(ship);
  commandRegistry.register(compatibility);
  commandRegistry.register(roast);
  commandRegistry.register(spin);
  commandRegistry.register(coinflip);
  commandRegistry.register(dice);
  commandRegistry.register(mathquiz);
  commandRegistry.register(trivia);
  commandRegistry.register(guessword);
  commandRegistry.register(answer);
  commandRegistry.register(skipquiz);
  commandRegistry.register(blur);
  commandRegistry.register(sharpen);
  commandRegistry.register(grayscale);
  commandRegistry.register(sepia);
  commandRegistry.register(metadata);
  commandRegistry.register(removemeta);
  commandRegistry.register(resize);
  commandRegistry.register(rotate);
  commandRegistry.register(flip);
  commandRegistry.register(compressimage);
  commandRegistry.register(brightness);
  commandRegistry.register(saturation);
  commandRegistry.register(contrast);
  commandRegistry.register(pixelate);
  commandRegistry.register(enhance);
  commandRegistry.register(denoise);
  commandRegistry.register(toimage);
  commandRegistry.register(tojpg);
  commandRegistry.register(topng);
  commandRegistry.register(towebp);
  commandRegistry.register(bassboost);
  commandRegistry.register(nightcore);
  commandRegistry.register(reverb);
  commandRegistry.register(echo);
  commandRegistry.register(compressaudio);
  commandRegistry.register(vocalremover);
  commandRegistry.register(toaudio);
  commandRegistry.register(tomp3);
  commandRegistry.register(towav);
  commandRegistry.register(toogg);
  commandRegistry.register(trimvideo);
  commandRegistry.register(videospeed);
  commandRegistry.register(extractaudio);
  commandRegistry.register(videogif);
  commandRegistry.register(hidden(bwsticker));
  commandRegistry.register(hidden(sepiasticker));
  commandRegistry.register(hidden(vintagesticker));
  commandRegistry.register(hidden(cartoonsticker));
  commandRegistry.register(hidden(glitchsticker));
  commandRegistry.register(hidden(memesticker));
  commandRegistry.register(hidden(quotesticker));
  commandRegistry.register(hidden(stext));
  commandRegistry.register(hidden(srevert));
  commandRegistry.register(hidden(circlesticker));
  commandRegistry.register(hidden(roundedsticker));
  commandRegistry.register(hidden(bordersticker));
  commandRegistry.register(hidden(urlsticker));
  commandRegistry.register(hidden(sbrat));
}

export default loadCommands;
