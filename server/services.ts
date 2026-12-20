import { AccessLinks } from "./access-links";
import { db } from "./db/client";
import { createImageStore, ImageService } from "./images";
import { createExtractor } from "./imports/extractor";
import { ImportService } from "./imports/service";
import { PushService } from "./push";
import { RecipeService } from "./recipes/service";
import { SecretService } from "./secrets";
import { UserService } from "./users";

const images = new ImageService(db, createImageStore());
const secrets = new SecretService(db);

export const services = {
  recipes: new RecipeService(db),
  images,
  push: new PushService(db),
  links: new AccessLinks(db),
  users: new UserService(db),
  secrets,
  imports: new ImportService(db, secrets, images, createExtractor()),
};

export type Services = typeof services;
